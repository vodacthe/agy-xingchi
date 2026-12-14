import * as http from 'node:http';
import * as https from 'node:https';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { CustomModel } from '../proxy';
import { resolveApiFormat } from '../providers';
import { isXingchiUrl } from '../xingchi';
import { beginDiagnosticRequest } from '../diagnostics';
import * as registry from './registry';
import { CircuitBreaker } from './circuitBreaker';
import {
  appendModelSystemPrompt,
  applyRequestOptions,
  GeminiBody,
  isAntigravityCompactionRequest,
  parseRetryAfter,
  trimContext,
} from './requestOptions';
import { activeStreamContexts, modelReasoningContent, modelToolCallIds, stateTimestamps } from './shared';
import { collectToolSchemas } from './translators/utils';
import { collectArtifactContext } from './artifactMetadata';
import { omitUnsupportedToolImages } from './translators/images';
import { detectModelCapabilities } from './modelUtils';
import { subagentRouting, SubagentRoutingError } from './subagentRouting';
import { resolveConfiguredSubagentModel } from './subagentModels';
import { reasoningReplayCache } from './reasoningReplay';
import {
  applyCachedCompaction,
  clearCompactionCache,
  compactTurnHistory,
  isSessionTurnLimitError,
} from './turnCompaction';

const circuits = new CircuitBreaker();
const controllers = new Set<AbortController>();
const counts = {
  requests: 0,
  active: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  upstreamAttempts: 0,
  retries: 0,
  fallbacks: 0,
  circuitSkips: 0,
};

export interface LastProxyError {
  timestamp: number;
  model: string;
  displayName?: string;
  status: number;
  message: string;
}

let lastProxyError: LastProxyError | null = null;

export function getLastProxyError(): LastProxyError | null {
  return lastProxyError ? { ...lastProxyError } : null;
}

export function getProxyMetrics() {
  return { ...counts, circuits: circuits.snapshot() };
}

export function stopCustomRequests(): void {
  for (const controller of controllers) controller.abort();
  reasoningReplayCache.clear();
  clearCompactionCache();
}

async function summarizeViaUpstream(
  url: URL,
  headers: registry.ProviderHeaders,
  model: CustomModel,
  externalName: string,
  format: ReturnType<typeof resolveApiFormat>,
  transcript: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  const prompt =
    'Summarize this earlier conversation history concisely so an assistant can seamlessly continue the work. ' +
    'Preserve: user goals, key decisions, modified file paths, resolved bugs, and remaining open tasks. ' +
    'Output plain concise bullet points only.\n\n' +
    transcript;
  const payload =
    format === 'responses'
      ? {
          model: externalName,
          store: false,
          stream: true,
          reasoning: { effort: 'low' },
          input: [{ type: 'message', role: 'user', content: prompt }],
        }
      : format === 'anthropic'
        ? {
            model: externalName,
            max_tokens: 1500,
            stream: false,
            messages: [{ role: 'user', content: prompt }],
          }
        : {
            model: externalName,
            stream: false,
            max_tokens: 1500,
            messages: [{ role: 'user', content: prompt }],
          };
  return await new Promise<string | undefined>((resolve) => {
    let settled = false;
    const done = (value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      req.destroy();
      resolve(value?.trim() || undefined);
    };
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: 'POST', headers, rejectUnauthorized: !model.allowUnauthorized },
      (upstream) => {
        if ((upstream.statusCode || 500) < 200 || (upstream.statusCode || 500) >= 300) {
          upstream.resume();
          done(undefined);
          return;
        }
        const isSse = String(upstream.headers['content-type']).includes('text/event-stream');
        const chunks: Buffer[] = [];
        let size = 0;
        upstream.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 512 * 1024) chunks.push(chunk);
        });
        upstream.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (!isSse) {
            try {
              const parsed = JSON.parse(raw) as Record<string, any>;
              const text =
                parsed?.choices?.[0]?.message?.content ||
                parsed?.output_text ||
                (Array.isArray(parsed?.content)
                  ? parsed.content.map((part: { text?: string }) => part?.text || '').join('')
                  : '');
              done(typeof text === 'string' ? text : undefined);
            } catch {
              done(undefined);
            }
            return;
          }
          let out = '';
          for (const line of raw.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const evt = JSON.parse(data) as Record<string, any>;
              if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') out += evt.delta;
              else if (typeof evt.choices?.[0]?.delta?.content === 'string') out += evt.choices[0].delta.content;
              else if (evt.type === 'content_block_delta' && typeof evt.delta?.text === 'string') out += evt.delta.text;
            } catch {
              // ignore malformed SSE chunks
            }
          }
          done(out);
        });
        upstream.on('error', () => done(undefined));
      },
    );
    const onAbort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), 25_000);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', () => done(undefined));
    req.end(JSON.stringify(payload));
  });
}

class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly retryable = true,
    readonly retryAfter = 0,
    readonly mayFallback = true,
  ) {
    super(message);
  }
}

function asUpstreamError(error: unknown): UpstreamError {
  if (error instanceof SubagentRoutingError) return new UpstreamError(error.message, error.status, false, 0, false);
  return error instanceof UpstreamError ? error : new UpstreamError('Upstream connection failed.');
}

function clearRequestState(key: string): void {
  activeStreamContexts.delete(key);
  modelReasoningContent.delete(key);
  modelToolCallIds.delete(key);
  for (const timestamps of Object.values(stateTimestamps)) timestamps.delete(key);
}

function envelope(value: unknown, cloud: boolean): unknown {
  return cloud ? { response: value, traceId: '', metadata: {} } : value;
}

function validateToolArguments(value: unknown): void {
  let parsed: unknown = value;
  try {
    if (typeof value === 'string') parsed = JSON.parse(value || '{}');
  } catch {
    throw new UpstreamError('Upstream returned incomplete tool arguments.', 502, false, 0, false);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UpstreamError('Upstream returned invalid tool arguments.', 502, false, 0, false);
  }
}

export function classifyXingchiError(status: number, errorBody: string): string | undefined {
  if (status === 403 && /client_not_allowed/i.test(errorBody)) {
    return 'XingchiAPI rejected this client (HTTP 403 client_not_allowed). XingchiAPI restricts OpenAI models to clients on its official allowlist.';
  }
  if (status === 400 && /chat_completions_disabled/i.test(errorBody)) {
    return 'XingchiAPI disabled /v1/chat/completions (HTTP 400). Switch this model format to responses.';
  }
  return undefined;
}

export function extractUpstreamErrorSummary(errorBody: string): string {
  if (!errorBody) return '';
  let message = '';
  let code = '';
  try {
    const parsed = JSON.parse(errorBody) as {
      error?: { message?: unknown; code?: unknown; type?: unknown } | string;
      message?: unknown;
      code?: unknown;
    };
    if (typeof parsed?.error === 'string') message = parsed.error;
    else if (parsed?.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.message === 'string') message = parsed.error.message;
      if (typeof parsed.error.code === 'string') code = parsed.error.code;
      else if (typeof parsed.error.type === 'string') code = parsed.error.type;
    }
    if (!message && typeof parsed?.message === 'string') message = parsed.message;
    if (!code && typeof parsed?.code === 'string') code = parsed.code;
  } catch {
    return '';
  }
  const clean = (value: string) =>
    value
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
  const cleanMessage = clean(message).slice(0, 260);
  const cleanCode = clean(code).slice(0, 64);
  if (!cleanMessage && !cleanCode) return '';
  if (cleanCode && cleanMessage && !cleanMessage.toLowerCase().includes(cleanCode.toLowerCase())) {
    return `${cleanMessage} (${cleanCode})`;
  }
  return cleanMessage || cleanCode;
}

function candidateHasVisibleText(candidate: unknown): boolean {
  const content = (candidate as { content?: { parts?: { text?: unknown; thought?: boolean }[] } })?.content;
  return (
    Array.isArray(content?.parts) &&
    content.parts.some(
      (part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim().length > 0,
    )
  );
}

async function boundedErrorBody(upstream: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const limit = 16 * 1024;
  const timer = setTimeout(() => upstream.destroy(), 1000);
  timer.unref();
  try {
    for await (const chunk of upstream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const bounded = bytes.subarray(0, limit - size);
      chunks.push(bounded);
      size += bounded.length;
      if (size >= limit) break;
    }
  } catch {
    // Preserve status error on truncated reads.
  } finally {
    clearTimeout(timer);
    upstream.destroy();
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function toolSchemaErrorHint(body: string): string {
  let message = body;
  if (message.startsWith('{') || message.startsWith('[')) {
    try {
      const data = JSON.parse(message) as {
        message?: unknown;
        error?: { message?: unknown };
        errors?: { message?: unknown }[];
      };
      message = [
        data?.message,
        data?.error?.message,
        ...(Array.isArray(data?.errors) ? data.errors.map((item) => item?.message) : []),
      ]
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
    } catch {
      return '';
    }
  }
  if (!/\b(?:schema|parameters)\b/i.test(message) || !/\b(?:invalid|rejected|not of type|must be)\b/i.test(message)) {
    return '';
  }
  const bounds = [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains',
  ].filter((keyword) => new RegExp(`\\b${keyword}\\b`).test(message));
  return bounds.length
    ? ` Tool schema rejected; check non-negative integer constraints (${bounds.join(', ')}).`
    : ' Tool schema rejected; check the declared parameter types and constraints.';
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function waitForDrain(res: http.ServerResponse): Promise<void> {
  if (!res.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const drain = () => {
      res.removeListener('close', closed);
      resolve();
    };
    const closed = () => {
      res.removeListener('drain', drain);
      reject(new Error('Cancelled'));
    };
    res.once('drain', drain);
    res.once('close', closed);
  });
}

export function buildFallbackChain(primary: CustomModel, allModels: CustomModel[]): CustomModel[] {
  const names = new Set([primary.name]);
  const chain = [primary];
  for (const name of primary.fallbackModels || []) {
    const model = allModels.find((candidate) => candidate.name === name && candidate.enabled !== false);
    if (model && !names.has(name)) {
      names.add(name);
      chain.push(model);
    }
  }
  return chain;
}

export async function runCustomModelRequest(
  res: http.ServerResponse,
  primary: CustomModel,
  originalBody: GeminiBody,
  isStream: boolean,
  allModels: CustomModel[],
  cloudEnvelope = true,
  kind: 'request' | 'generation-test' = 'request',
): Promise<void> {
  const resolveSubagent = (selector: string) => resolveConfiguredSubagentModel(allModels, selector)?.name;
  let prepared: ReturnType<typeof subagentRouting.prepareRequest>;
  try {
    prepared = subagentRouting.prepareRequest(originalBody, resolveSubagent, primary.name);
    originalBody = prepared.body;
    if (prepared.modelName) primary = resolveConfiguredSubagentModel(allModels, prepared.modelName)!;
  } catch (error) {
    res.writeHead(error instanceof SubagentRoutingError ? error.status : 400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: error instanceof SubagentRoutingError ? error.message : 'Invalid subagent routing request.' },
      }),
    );
    return;
  }

  const compactionEffort = isAntigravityCompactionRequest(originalBody) ? primary.compactionReasoningEffort : undefined;
  const toolSchemas = collectToolSchemas(originalBody);
  const artifactContext = collectArtifactContext(originalBody, toolSchemas);
  const controller = new AbortController();
  const { signal } = controller;
  controllers.add(controller);
  counts.requests += 1;
  counts.active += 1;
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  let completed = false;
  let upstreamOutput = false;
  const deadline = Date.now() + (primary.retryBudgetMs ?? Math.max(primary.timeout ?? 120_000, 120_000));
  let failure = new UpstreamError('No configured model is currently available.', 503);
  let effectiveModel = primary;
  const diagnostic = beginDiagnosticRequest({
    model: primary.name,
    provider: primary.provider,
    stream: isStream,
    kind,
  });

  const writeCandidate = (candidate: unknown) => {
    if (signal.aborted || res.destroyed) throw new Error('Cancelled');
    prepared.context.modelName = effectiveModel.name;
    const routed = subagentRouting.rewriteCandidate(candidate, prepared.context, resolveSubagent);
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
    }
    res.write(`data: ${JSON.stringify(envelope({ candidates: [routed] }, cloudEnvelope))}\n\n`);
  };

  try {
    const chain = buildFallbackChain(primary, allModels);
    modelLoop: for (let modelIndex = 0; modelIndex < chain.length; modelIndex++) {
      const model = chain[modelIndex];
      if (signal.aborted) break;
      if (Date.now() >= deadline) {
        failure = new UpstreamError('Request retry budget exhausted.', 504, false);
        break;
      }
      const circuitKey = JSON.stringify([model.name, model.apiUrl, model.apiFormat || model.provider]);
      if (!circuits.acquire(circuitKey, model.circuitBreaker)) {
        counts.circuitSkips += 1;
        continue;
      }
      if (modelIndex > 0) counts.fallbacks += 1;
      let modelFailed = false;
      const retries = kind === 'generation-test' ? 0 : Math.min(5, Math.max(0, model.maxRetries ?? 3));
      const isXingchiModel = model.provider === 'xingchi' || isXingchiUrl(model.apiUrl);
      let activeOriginalBody = isXingchiModel ? applyCachedCompaction(originalBody) : originalBody;
      let turnCompacted = false;

      for (let attempt = 0; attempt <= retries; attempt++) {
        const stateKey = randomUUID();
        let replayReasoning = '';
        const replayCalls: unknown[] = [];
        let replayOverflow = false;
        const observeCandidate = (candidate: unknown) => {
          const parts = (candidate as { content?: { parts?: Record<string, unknown>[] } })?.content?.parts;
          for (const part of parts || []) {
            if (replayOverflow) break;
            if (part.thought === true && typeof part.text === 'string') replayReasoning += part.text;
            if (part.functionCall) replayCalls.push(part);
            if (replayReasoning.length > 256 * 1024 || replayCalls.length > 128) {
              replayOverflow = true;
              replayReasoning = '';
              replayCalls.length = 0;
            }
          }
        };
        let request: http.ClientRequest | undefined;
        let totalTimer: ReturnType<typeof setTimeout> | undefined;
        const abort = () => request?.destroy(new Error('Cancelled'));
        try {
          if (signal.aborted) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new UpstreamError('Request retry budget exhausted.', 504, false);
          effectiveModel = model;
          diagnostic.resetUsage();
          const format = resolveApiFormat(model.provider, model.apiFormat);
          const externalName = model.externalModelName || model.name.replace(/^models\//, '');

          let payload: Record<string, unknown>;
          let url: URL;
          let headers: registry.ProviderHeaders;
          try {
            const requestedOutput = Number(activeOriginalBody.generationConfig?.maxOutputTokens) || 0;
            const outputBudget =
              model.maxOutputTokens ??
              (requestedOutput
                ? Math.min(requestedOutput, detectModelCapabilities(model).maxOutputTokens)
                : model.contextWindow
                  ? Math.min(4000, Math.max(1, Math.floor(model.contextWindow / 4)))
                  : 0);
            const history =
              format === 'openai' || format === 'responses'
                ? reasoningReplayCache.restore(activeOriginalBody, model)
                : activeOriginalBody;
            const prompted = appendModelSystemPrompt(history, model.systemPrompt);
            const guardedBody = omitUnsupportedToolImages(prompted, detectModelCapabilities(model).supportsImages);
            const body = trimContext(guardedBody, model.contextWindow, outputBudget);
            const effective = outputBudget ? { ...model, maxOutputTokens: outputBudget } : model;
            const upstreamStream =
              isStream || (format === 'responses' && (model.provider === 'xingchi' || isXingchiUrl(model.apiUrl)));
            payload = applyRequestOptions(
              registry.translateRequest(model.provider, body, externalName, format, stateKey) as Record<
                string,
                unknown
              >,
              effective,
              format,
              upstreamStream,
              compactionEffort,
            );
            const target = model.rawUrl
              ? model.apiUrl
              : registry.getProviderUrl(
                  model.apiUrl,
                  externalName,
                  upstreamStream,
                  registry.getTranslator(model.provider, format),
                );
            url = new URL(target);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported endpoint protocol');
            headers = registry.getProviderHeaders(model.provider, model.apiKey, format);
            for (const [key, value] of Object.entries(model.customHeaders || {})) {
              if (/^(host|content-length|connection|transfer-encoding)$/i.test(key)) {
                throw new Error('Reserved HTTP header');
              }
              http.validateHeaderName(key);
              http.validateHeaderValue(key, value);
              headers[key] = value;
            }
          } catch (error) {
            throw new UpstreamError(`Invalid model configuration: ${(error as Error).message}`, 400, false, 0, false);
          }

          counts.upstreamAttempts += 1;
          const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
            request = (url.protocol === 'https:' ? https : http).request(
              url,
              { method: 'POST', headers, rejectUnauthorized: !model.allowUnauthorized },
              resolve,
            );
            request.once('error', reject);
            request.setTimeout(model.idleTimeout ?? 30_000, () =>
              request?.destroy(new UpstreamError('Upstream idle timeout.', 504)),
            );
            totalTimer = setTimeout(
              () => request?.destroy(new UpstreamError('Upstream request timeout.', 504)),
              Math.min(model.timeout ?? 120_000, remaining),
            );
            signal.addEventListener('abort', abort, { once: true });
            request.end(JSON.stringify(payload));
          });

          const status = upstream.statusCode || 502;
          if (status < 200 || status >= 300) {
            const xingchi = model.provider === 'xingchi' || isXingchiUrl(model.apiUrl);
            const errorBody = await boundedErrorBody(upstream);
            const retryAfter = parseRetryAfter(upstream.headers['retry-after']);
            const hint = status === 400 || status === 422 ? toolSchemaErrorHint(errorBody) : '';
            upstream.destroy();
            if (xingchi && !turnCompacted && isSessionTurnLimitError(status, errorBody) && !signal.aborted) {
              turnCompacted = true;
              const compacted = await compactTurnHistory(activeOriginalBody, (transcript) =>
                summarizeViaUpstream(url, headers, model, externalName, format, transcript, signal),
              );
              if (compacted !== activeOriginalBody) {
                activeOriginalBody = compacted;
                attempt -= 1;
                continue;
              }
            }
            const xingchiMessage = xingchi ? classifyXingchiError(status, errorBody) : undefined;
            if (xingchiMessage) {
              throw new UpstreamError(xingchiMessage, status, false, 0, false);
            }
            const summary = extractUpstreamErrorSummary(errorBody);
            const detail = summary ? ` ${summary}` : '';
            throw new UpstreamError(
              `Upstream returned HTTP ${status}.${detail}${hint}`,
              status,
              status === 408 || status === 429 || status >= 500,
              retryAfter,
              status !== 400 && status !== 422,
            );
          }

          const upstreamSse = String(upstream.headers['content-type']).includes('text/event-stream');
          if (
            (isStream || kind === 'generation-test' || upstreamSse) &&
            upstreamSse
          ) {
            const decoder = new StringDecoder('utf8');
            let buffer = '';
            let dataLines: string[] = [];
            let emitted = false;
            let emittedText = false;
            let finalReason = false;
            let lastFinishReason: string | undefined;
            let terminal = false;
            const bufferedParts: Record<string, unknown>[] = [];
            const event = () => {
              const data = dataLines.join('\n');
              dataLines = [];
              if (!data) return;
              let chunk: Record<string, any>;
              if (data.trim() === '[DONE]') {
                terminal = true;
                if (format !== 'openai' || !activeStreamContexts.has(stateKey)) return;
                chunk = { choices: [{ delta: {}, finish_reason: 'stop' }] };
              } else {
                try {
                  chunk = JSON.parse(data);
                } catch {
                  throw new UpstreamError('Upstream sent malformed SSE JSON.');
                }
              }
              if (chunk.error || chunk.type === 'error' || chunk.type === 'response.failed') {
                throw new UpstreamError('Upstream reported a stream error.');
              }
              diagnostic.observe(chunk, format);
              const delta = chunk.choices?.[0]?.delta;
              if (
                delta?.content ||
                delta?.reasoning_content ||
                delta?.reasoning ||
                delta?.tool_calls?.length ||
                chunk.content_block?.type === 'tool_use' ||
                chunk.delta?.text ||
                chunk.delta?.thinking ||
                chunk.delta?.partial_json ||
                (chunk.type === 'response.output_text.delta' && chunk.delta) ||
                (chunk.type === 'response.reasoning_summary_text.delta' && chunk.delta) ||
                (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call')
              ) {
                upstreamOutput = true;
              }
              if (
                chunk.type === 'message_stop' ||
                chunk.type === 'response.completed' ||
                chunk.type === 'response.incomplete' ||
                chunk.choices?.[0]?.finish_reason
              ) {
                terminal = true;
              }
              if (
                (chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'tool_use') ||
                chunk.choices?.[0]?.finish_reason
              ) {
                const pending = activeStreamContexts.get(stateKey)?.toolCalls || {};
                const completedTools = new Map(Object.entries(pending).map(([index, tool]) => [index, tool.arguments]));
                if (format === 'openai' && Array.isArray(delta?.tool_calls)) {
                  for (const tool of delta.tool_calls) {
                    const index = String(tool.index ?? 0);
                    completedTools.set(index, (completedTools.get(index) || '') + (tool.function?.arguments || ''));
                  }
                }
                for (const args of completedTools.values()) validateToolArguments(args);
              }
              if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
                validateToolArguments(chunk.item.arguments);
              }
              const mapped = registry.translateStreamChunk(
                model.provider,
                chunk,
                stateKey,
                format,
                stateKey,
                toolSchemas,
                artifactContext,
              ) as { content?: { parts?: unknown[] }; finishReason?: string } | null;
              if (mapped) {
                observeCandidate(mapped);
                if (mapped.content?.parts?.length) emitted = true;
                if (candidateHasVisibleText(mapped)) emittedText = true;
                if (mapped.finishReason && mapped.finishReason !== 'OTHER') {
                  finalReason = true;
                  lastFinishReason = mapped.finishReason;
                }
                if (emitted && kind !== 'generation-test') {
                  if (isStream) writeCandidate(mapped);
                  else if (Array.isArray(mapped.content?.parts)) {
                    for (const part of mapped.content.parts as Record<string, unknown>[]) {
                      const prev = bufferedParts[bufferedParts.length - 1];
                      if (
                        typeof part.text === 'string' &&
                        prev &&
                        typeof prev.text === 'string' &&
                        Boolean(prev.thought) === Boolean(part.thought) &&
                        !prev.functionCall &&
                        !part.functionCall
                      ) {
                        prev.text = `${prev.text}${part.text}`;
                      } else {
                        bufferedParts.push({ ...part });
                      }
                    }
                  }
                }
              }
            };
            const drain = () => {
              let index: number;
              while ((index = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, index).replace(/\r$/, '');
                buffer = buffer.slice(index + 1);
                if (!line) event();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
              }
            };
            for await (const bytes of upstream) {
              if (signal.aborted) throw new Error('Cancelled');
              buffer += decoder.write(bytes as Buffer);
              if (buffer.length + dataLines.join('').length > 2 * 1024 * 1024) {
                throw new UpstreamError('Upstream SSE event is too large.', 502, false);
              }
              drain();
              await waitForDrain(res);
            }
            buffer += decoder.end();
            if (buffer) buffer += '\n';
            drain();
            event();
            if (!emitted) throw new UpstreamError('Upstream returned an empty stream.');
            if (!terminal) throw new UpstreamError('Upstream stream ended before completion.', 502, false);
            if (kind === 'generation-test') {
              if (!emittedText) {
                throw new UpstreamError(
                  'The provider did not return generated text. Check the model and test output budget.',
                  502,
                  false,
                  0,
                  false,
                );
              }
              if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json' });
            } else if (!isStream) {
              prepared.context.modelName = effectiveModel.name;
              const merged = {
                candidates: [
                  {
                    content: { parts: bufferedParts, role: 'model' },
                    finishReason: lastFinishReason || 'STOP',
                    index: 0,
                  },
                ],
              };
              const routed = subagentRouting.rewriteResponse(merged, prepared.context, resolveSubagent);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
            } else if (!finalReason) {
              writeCandidate({ content: { parts: [], role: 'model' }, finishReason: 'STOP', index: 0 });
            }
          } else {
            let size = 0;
            const chunks: Buffer[] = [];
            for await (const bytes of upstream) {
              size += bytes.length;
              if (size > 20 * 1024 * 1024) throw new UpstreamError('Upstream response exceeds 20 MB.', 502, false);
              chunks.push(bytes as Buffer);
            }
            let parsed: Record<string, any>;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              throw new UpstreamError('Upstream returned invalid JSON.');
            }
            if (parsed.error) throw new UpstreamError('Upstream returned an error response.');
            diagnostic.observe(parsed, format);
            if (
              (format === 'openai' && !parsed.choices?.[0]?.message) ||
              (format === 'responses' && !Array.isArray(parsed.output)) ||
              (format === 'anthropic' && !Array.isArray(parsed.content))
            ) {
              throw new UpstreamError('Upstream returned an invalid completion.');
            }
            if (parsed.choices?.[0]?.message?.tool_calls?.length) {
              upstreamOutput = true;
              for (const tool of parsed.choices[0].message.tool_calls) validateToolArguments(tool.function?.arguments);
            }
            if (format === 'responses') {
              for (const item of parsed.output || []) {
                if (item?.type === 'function_call') validateToolArguments(item.arguments);
              }
            }
            const mapped = registry.translateResponse(
              model.provider,
              parsed,
              stateKey,
              format,
              toolSchemas,
              artifactContext,
            ) as { candidates?: unknown[] };
            if (!mapped?.candidates?.length) throw new UpstreamError('Upstream returned no candidates.');
            for (const candidate of mapped.candidates) observeCandidate(candidate);
            if (kind === 'generation-test' && !mapped.candidates.some(candidateHasVisibleText)) {
              throw new UpstreamError(
                'The provider did not return generated text. Check the model and test output budget.',
                502,
                false,
                0,
                false,
              );
            }
            if (isStream) {
              for (const candidate of mapped.candidates) writeCandidate(candidate);
            } else {
              prepared.context.modelName = effectiveModel.name;
              const routed = subagentRouting.rewriteResponse(mapped, prepared.context, resolveSubagent);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
            }
          }

          if (!replayOverflow && !signal.aborted) {
            reasoningReplayCache.record(originalBody, model, [{ text: replayReasoning, thought: true }, ...replayCalls]);
          }
          circuits.succeed(circuitKey);
          completed = true;
          lastProxyError = null;
          counts.succeeded += 1;
          res.end();
          return;
        } catch (error) {
          failure = asUpstreamError(error);
          if (signal.aborted) {
            circuits.cancel(circuitKey);
            break modelLoop;
          }
          if (res.headersSent || upstreamOutput) {
            circuits.fail(circuitKey, model.circuitBreaker);
            break modelLoop;
          }
          if (failure.retryable && attempt < retries && Date.now() < deadline) {
            counts.retries += 1;
            request?.destroy();
            if (totalTimer) clearTimeout(totalTimer);
            signal.removeEventListener('abort', abort);
            await delay(Math.min(failure.retryAfter || 500 * 2 ** attempt, Math.max(1, deadline - Date.now())), signal);
          } else {
            modelFailed = true;
            break;
          }
        } finally {
          if (totalTimer) clearTimeout(totalTimer);
          signal.removeEventListener('abort', abort);
          request?.destroy();
          clearRequestState(stateKey);
        }
      }
      if (modelFailed) circuits.fail(circuitKey, model.circuitBreaker);
      else circuits.cancel(circuitKey);
      if (!failure.mayFallback) break;
    }

    if (!signal.aborted) {
      lastProxyError = {
        timestamp: Date.now(),
        model: effectiveModel.externalModelName || effectiveModel.name,
        displayName: effectiveModel.displayName,
        status: failure.status,
        message: failure.message,
      };
    }
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      if (res.headersSent) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: { message: failure.message, code: failure.status } })}\n\n`);
      } else {
        res.writeHead(failure.status, { 'Content-Type': 'application/json' });
        res.write(JSON.stringify({ error: { message: failure.message } }));
      }
      res.end();
    }
  } catch {
    if (!signal.aborted) {
      lastProxyError = {
        timestamp: Date.now(),
        model: effectiveModel.externalModelName || effectiveModel.name,
        displayName: effectiveModel.displayName,
        status: failure.status,
        message: failure.message,
      };
    }
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Model request failed.' } }));
    }
  } finally {
    res.removeListener('close', onClose);
    controllers.delete(controller);
    counts.active -= 1;
    diagnostic.finish({
      outcome: signal.aborted ? 'cancelled' : completed ? 'succeeded' : 'failed',
      status: signal.aborted ? undefined : completed ? 200 : failure.status,
      model: effectiveModel.name,
      provider: effectiveModel.provider,
    });
    if (!completed) {
      if (signal.aborted) counts.cancelled += 1;
      else counts.failed += 1;
    }
  }
}
