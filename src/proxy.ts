/** Local proxy server routing Xingchi models while passing native Gemini requests through cleanly. */
import * as http from 'node:http';
import * as https from 'node:https';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import log from './logger';

export interface CustomModel {
  name: string;
  displayName: string;
  description: string;
  provider: string;
  apiKey: string;
  apiUrl: string;
  externalModelName: string;
  allowUnauthorized?: boolean;
  encrypted?: boolean;
  timeout?: number;
  maxRetries?: number;
  enabled?: boolean;
  nativeRoles?: import('./proxy/modelCatalog').NativeModelRole[];
  apiFormat?: import('./providers').ApiFormat;
  fallbackModels?: string[];
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  compactionReasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  compactionThresholdPercent?: number;
  thinkingBudget?: number;
  maxOutputTokens?: number;
  contextWindow?: number;
  idleTimeout?: number;
  retryBudgetMs?: number;
  circuitBreaker?: import('./proxy/circuitBreaker').CircuitBreakerOptions;
  customHeaders?: Record<string, string>;
  encryptedHeaders?: boolean;
  extraBody?: Record<string, unknown>;
  systemPrompt?: string;
  rawUrl?: boolean;
  supportsVision?: boolean;
  supportsThinking?: boolean;
  [key: string]: unknown;
}

interface GeminiRequestBody {
  [key: string]: unknown;
  model?: string;
  modelId?: string;
  model_id?: string;
  sessionId?: string;
  conversationId?: string;
  labels?: Record<string, unknown>;
  request?: GeminiRequestBody;
  systemInstruction?: { parts: { text?: string }[] };
  contents?: {
    parts?: { text?: string; functionCall?: unknown; functionResponse?: unknown; thought?: boolean }[];
    role?: string;
  }[];
  tools?: unknown[];
  generationConfig?: { temperature?: number; maxOutputTokens?: number };
}

export interface ProxyStartOptions {
  port?: number;
  dataDirectory?: string;
  handleManagement?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  allowLanguageServerRouting?: boolean;
  shutdownGraceMs?: number;
  ideCloudCodeRouting?: boolean;
}

import {
  modelToolCallIds,
  modelReasoningContent,
  activeStreamContexts,
  translatedToolCalls,
  startCleanupInterval,
  stopCleanupInterval,
} from './proxy/shared';
import { detectModelCapabilities, nativeCatalogCapabilities, nativeModelExperiments } from './proxy/modelUtils';
import { CloudCodeRouting } from './proxy/cloudCodeRouting';
import {
  catalogModelSlug,
  catalogDisplayNames,
  fallbackModelDisplayName,
  localModelSlug,
  mergeCloudCodeCatalog,
  mergeOrchestratorModelRoles,
  type OrchestratorRoleIds,
} from './proxy/modelCatalog';
import { allocateModelIdentities, ModelIdentity } from './modelIdentity';
import { runCustomModelRequest, getProxyMetrics, stopCustomRequests } from './proxy/customRequest';
import { readModelConfig, writeJsonAtomic } from './modelStore';
import { getRequiredProxyPort, listenProxy } from './proxy/listen';
import { subagentRouting, SubagentRoutingError } from './proxy/subagentRouting';
import { resolveConfiguredSubagentModel } from './proxy/subagentModels';
import {
  authenticatedGoogleFileUrl,
  guardLoopbackRequest,
  languageServerModelsUrl,
  localFilePath,
} from './proxy/loopbackSecurity';
import { forwardNativeGeneration, NativeSubagentRouting } from './proxy/nativeSubagentResponse';
import { validateCustomModel } from './schemaValidator';
import * as cryptoStore from './cryptoStore';

let server: http.Server | null = null;
let proxyPort = 0;
let startingProxy: Promise<number> | null = null;
let stoppingProxy: Promise<void> | null = null;
let serviceDataDirectory: string | undefined;
const DEFAULT_SHUTDOWN_GRACE_MS = 1500;
let shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS;
let cloudCodeRouting: CloudCodeRouting | undefined;
const upstreamRequests = new Set<http.ClientRequest>();
let languageServerPortResolver: (() => number | undefined) | undefined;
let languageServerRoutingEnabled = false;

export function setLanguageServerPortResolver(resolve: () => number | undefined): void {
  languageServerPortResolver = resolve;
}

function currentLanguageServerPort(): number | undefined {
  if (!languageServerRoutingEnabled) return undefined;
  try {
    return languageServerPortResolver?.();
  } catch {
    return undefined;
  }
}

function trackUpstream(request: http.ClientRequest): void {
  upstreamRequests.add(request);
  request.once('close', () => upstreamRequests.delete(request));
  if (stoppingProxy) request.destroy();
}

function stopUpstreams(): void {
  for (const request of upstreamRequests) request.destroy();
}

function rejectDuringShutdown(res: http.ServerResponse): boolean {
  if (!stoppingProxy) return false;
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(503, { Connection: 'close', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Proxy is shutting down' }));
  }
  return true;
}

function getCustomModelsPath(): string {
  const dir = serviceDataDirectory || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(dir, 'custom_models.json');
}

function modelIdentities(models: CustomModel[], upstream?: unknown): Map<string, ModelIdentity> {
  try {
    const saved = readModelConfig(getCustomModelsPath()).filter((m) => typeof m.name === 'string' && m.name);
    const configured: CustomModel[] = [];
    const seen = new Set<string>();
    for (const model of [...saved, ...models] as CustomModel[]) {
      if (!seen.has(model.name)) {
        seen.add(model.name);
        configured.push(model);
      }
    }
    return new Map(
      allocateModelIdentities(path.dirname(getCustomModelsPath()), configured, upstream).map((id) => [id.name, id]),
    );
  } catch (error) {
    log.error('[Proxy] Native model identities unavailable:', error);
    return new Map(models.map((m) => [m.name, { name: m.name, catalogId: catalogModelSlug(m, models) }]));
  }
}

function matchCustomModel(models: CustomModel[], ...selectors: unknown[]): CustomModel | undefined {
  const identities = modelIdentities(models);
  for (const selector of selectors) {
    if (typeof selector !== 'string') continue;
    const exact = models.find((model) => model.name === selector);
    if (exact) return exact;
    const cleaned = selector.replace(/^models\//, '');
    const named = models.find(
      (model) => identities.get(model.name)?.catalogId === cleaned || localModelSlug(model) === cleaned,
    );
    if (named) return named;
  }
  return models.find((model) => {
    const identity = identities.get(model.name);
    return (
      identity?.placeholderId &&
      selectors.some(
        (selector) =>
          selector === identity.placeholderId ||
          selector === `models/${identity.placeholderId}` ||
          selector === identity.placeholderValue,
      )
    );
  });
}

function getAdvertisedModelCapabilities(model: CustomModel) {
  const cap = detectModelCapabilities(model);
  return {
    supportsImages: cap.supportsImages,
    supportsThinking: cap.isThinking,
    supportsVideo: false,
    supportedMimeTypes: {
      ...(cap.supportsImages
        ? { 'image/png': true, 'image/jpeg': true, 'image/webp': true, 'image/gif': true }
        : {}),
      'text/plain': true,
      'text/markdown': true,
      'text/html': true,
      'text/css': true,
      'text/xml': true,
      'text/csv': true,
      'application/json': true,
      'application/pdf': true,
      'application/x-javascript': true,
      'application/x-typescript': true,
      'application/x-python-code': true,
      'application/x-ipynb+json': true,
    },
  };
}

function customCloudCodeCatalog(upstream: unknown = {}): Record<string, unknown> {
  const models = loadCustomModels();
  const identities = modelIdentities(models, upstream);
  const labels = catalogDisplayNames(models, upstream);
  return mergeCloudCodeCatalog(
    upstream,
    models
      .filter((model) => identities.get(model.name)?.placeholderId)
      .map((model) => {
        const identity = identities.get(model.name)!;
        const slug = identity.catalogId;
        const cap = detectModelCapabilities(model);
        const nativeCap = nativeCatalogCapabilities(model);
        const modelExperiments = nativeModelExperiments(model);
        const capabilities = getAdvertisedModelCapabilities(model);
        return {
          slug,
          mapEntry: {
            displayName: labels.get(model.name),
            ...capabilities,
            recommended: true,
            maxTokens: nativeCap.maxTokens,
            maxOutputTokens: cap.maxOutputTokens,
            tokenizerType: 'LLAMA_WITH_SPECIAL',
            model: identity.placeholderId,
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            ...(modelExperiments ? { modelExperiments } : {}),
          },
          listEntry: {
            name: 'models/' + slug,
            version: '1.0',
            displayName: labels.get(model.name),
            description: model.description,
            ...capabilities,
            inputTokenLimit: cap.maxTokens,
            outputTokenLimit: cap.maxOutputTokens,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          },
        };
      }),
  );
}

const checkedConfigBackups = new Set<string>();

export function loadCustomModels(): CustomModel[] {
  const filePath = getCustomModelsPath();
  if (!fs.existsSync(filePath)) return [];

  try {
    const models = readModelConfig(filePath) as CustomModel[];
    const unprotected = (value: unknown) =>
      typeof value === 'string' && value && value !== 'none' && !/^(enc:|fallback:|local-gcm:)/.test(value);
    const retired = (value: unknown) => typeof value === 'string' && value.startsWith('fallback:');
    const needsMigration = models.some(
      (m) =>
        (!m.encrypted && unprotected(m.apiKey)) ||
        (!m.encryptedHeaders && Object.values(m.customHeaders || {}).some(unprotected)) ||
        [m.apiKey, ...Object.values(m.customHeaders || {})].some(retired),
    );
    if (needsMigration) {
      const encryptedModels = cryptoStore.encryptModels(models);
      for (const model of encryptedModels) {
        if (retired(model.apiKey)) model.apiKey = cryptoStore.protectStoredSecret(model.apiKey as string);
        if (model.customHeaders && typeof model.customHeaders === 'object') {
          model.customHeaders = Object.fromEntries(
            Object.entries(model.customHeaders).map(([name, value]) => [
              name,
              unprotected(value) || retired(value) ? cryptoStore.protectStoredSecret(String(value)) : String(value),
            ]),
          );
          model.encryptedHeaders = true;
        }
      }
      try {
        writeJsonAtomic(filePath, { models: encryptedModels });
      } catch (err) {
        log.error('[Proxy] Failed to migrate custom_models.json:', err);
      }
    }
    if (!checkedConfigBackups.has(filePath)) {
      checkedConfigBackups.add(filePath);
      cryptoStore.removePlaintextBackup(filePath);
    }

    const decrypted = cryptoStore.decryptModels(models) as CustomModel[];
    for (const model of decrypted) {
      if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(model.apiKey || '')) {
        model.enabled = false;
        log.warn('[Proxy] Skipping a model whose API key could not be decrypted');
        continue;
      }
      if (model.encryptedHeaders && model.customHeaders) {
        model.customHeaders = Object.fromEntries(
          Object.entries(model.customHeaders).map(([key, value]) => {
            const decoded = cryptoStore.decryptString(value);
            if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decoded || '')) model.enabled = false;
            return [key, decoded];
          }),
        );
        model.encryptedHeaders = false;
      }
    }

    const validModels: CustomModel[] = [];
    const seenNames = new Set<string>();
    for (const candidate of decrypted) {
      const validation = validateCustomModel(candidate);
      if (validation.valid && candidate.enabled !== false && !seenNames.has(candidate.name)) {
        seenNames.add(candidate.name);
        if (!candidate.displayName?.trim()) candidate.displayName = fallbackModelDisplayName(candidate);
        validModels.push(candidate);
      }
    }
    return validModels;
  } catch (e) {
    log.error('[Proxy] Failed to load custom_models.json:', e);
    return [];
  }
}

function forwardingHeaders(source: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const headers = { ...source };
  const nominated = String(headers.connection || '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  for (const name of [
    ...nominated,
    'connection',
    'keep-alive',
    'transfer-encoding',
    'te',
    'trailer',
    'upgrade',
    'proxy-authenticate',
    'proxy-authorization',
  ]) {
    delete headers[name];
  }
  return headers;
}

function hasSubagentTool(body: GeminiRequestBody): boolean {
  return (
    body.tools?.some((group) => {
      const declarations = (group as { functionDeclarations?: { name?: string }[] })?.functionDeclarations;
      return Array.isArray(declarations) && declarations.some((tool) => tool?.name === 'invoke_subagent');
    }) ||
    body.contents?.some((content) =>
      content.parts?.some((part) => (part.functionCall as { name?: string })?.name === 'invoke_subagent'),
    ) ||
    false
  );
}

function forwardCloudCodeCatalog(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer, targetUrl: string): void {
  const parsedUrl = new URL(req.url!, targetUrl);
  const fwdHeaders = forwardingHeaders(req.headers);
  fwdHeaders['host'] = parsedUrl.host;
  fwdHeaders['content-length'] = String(body.length);
  delete fwdHeaders['accept-encoding'];

  let responded = false;
  const reply = (catalog: unknown = {}, failure?: string) => {
    if (responded || res.headersSent || res.writableEnded || res.destroyed || res.socket?.destroyed) return;
    responded = true;
    if (failure) log.warn(`[Proxy] Native catalog unavailable from ${parsedUrl.host} (${failure}); listing saved models only.`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(customCloudCodeCatalog(catalog)));
  };
  const googleReq = https.request(parsedUrl, { method: req.method, headers: fwdHeaders as Record<string, string> }, (googleRes) => {
    const chunks: Buffer[] = [];
    let length = 0;
    googleRes.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > 8 * 1024 * 1024) {
        reply({}, 'response larger than 8 MB');
        googleReq.destroy();
        return;
      }
      chunks.push(bytes);
    });
    googleRes.on('error', () => reply({}, 'response error'));
    googleRes.on('aborted', () => reply({}, 'response aborted'));
    googleRes.on('end', () => {
      if (!googleRes.statusCode || googleRes.statusCode < 200 || googleRes.statusCode >= 300) {
        reply({}, `HTTP ${googleRes.statusCode || 'unknown'}`);
        return;
      }
      try {
        reply(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reply({}, 'unreadable response');
      }
    });
  });
  googleReq.setTimeout(30_000, () => {
    reply({}, 'timed out');
    googleReq.destroy();
  });
  googleReq.on('error', (error) => reply({}, error.message));
  trackUpstream(googleReq);
  if (body.length > 0) googleReq.write(body);
  googleReq.end();
}

function optedInOrchestratorRoleIds(): OrchestratorRoleIds {
  const models = loadCustomModels();
  if (!models.some((model) => Array.isArray(model.nativeRoles) && model.nativeRoles.length > 0)) {
    return { orchestrators: [], executors: [] };
  }
  const identities = modelIdentities(models);
  const orchestrators: string[] = [];
  const executors: string[] = [];
  const seenO = new Set<string>();
  const seenE = new Set<string>();
  for (const model of models) {
    const roles = model.nativeRoles;
    if (!Array.isArray(roles) || !roles.length) continue;
    const identity = identities.get(model.name);
    if (!identity?.placeholderId || !identity.catalogId) continue;
    if (roles.includes('orchestrator') && !seenO.has(identity.catalogId)) {
      seenO.add(identity.catalogId);
      orchestrators.push(identity.catalogId);
    }
    if (roles.includes('executor') && !seenE.has(identity.catalogId)) {
      seenE.add(identity.catalogId);
      executors.push(identity.catalogId);
    }
  }
  return { orchestrators, executors };
}

function forwardCloudCodeExperiments(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  targetUrl: string,
  roleIds: OrchestratorRoleIds,
): void {
  const parsedUrl = new URL(req.url!, targetUrl);
  const fwdHeaders = forwardingHeaders(req.headers);
  fwdHeaders['host'] = parsedUrl.host;
  fwdHeaders['content-length'] = String(body.length);
  delete fwdHeaders['accept-encoding'];
  let responded = false;
  const fail = (status: number, message: string) => {
    if (responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
    responded = true;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message } }));
  };
  const googleReq = https.request(parsedUrl, { method: req.method, headers: fwdHeaders as Record<string, string> }, (googleRes) => {
    const chunks: Buffer[] = [];
    let length = 0;
    let overflow = false;
    googleRes.on('data', (chunk: Buffer | string) => {
      if (overflow) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > 8 * 1024 * 1024) {
        overflow = true;
        fail(502, 'Upstream experiments response exceeded 8 MB');
        googleReq.destroy();
        return;
      }
      chunks.push(bytes);
    });
    googleRes.on('error', () => fail(502, 'Upstream experiments response error'));
    googleRes.on('aborted', () => fail(502, 'Upstream experiments response aborted'));
    googleRes.on('end', () => {
      if (overflow || responded || stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
      responded = true;
      const rawBody = Buffer.concat(chunks);
      const resHeaders = forwardingHeaders(googleRes.headers);
      let outBody = rawBody;
      resHeaders['content-length'] = String(rawBody.length);
      const encoding = googleRes.headers['content-encoding'];
      const uncompressed = !encoding || String(encoding).toLowerCase() === 'identity';
      if (googleRes.statusCode && googleRes.statusCode >= 200 && googleRes.statusCode < 300 && uncompressed) {
        try {
          const merged = mergeOrchestratorModelRoles(JSON.parse(rawBody.toString('utf8')), roleIds);
          if (merged.changed) {
            outBody = Buffer.from(JSON.stringify(merged.payload), 'utf8');
            delete resHeaders['content-encoding'];
            resHeaders['content-length'] = String(outBody.length);
          }
        } catch {
          /* Pass through unmodified */
        }
      }
      res.writeHead(googleRes.statusCode || 502, resHeaders);
      res.end(outBody);
    });
  });
  googleReq.setTimeout(30_000, () => {
    fail(502, 'Upstream experiments request timed out');
    googleReq.destroy();
  });
  googleReq.on('error', (error) => fail(502, error.message));
  trackUpstream(googleReq);
  if (body.length > 0) googleReq.write(body);
  googleReq.end();
}

function proxyToGoogle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reqBody: Buffer,
  nativeSubagent?: NativeSubagentRouting,
): void {
  const generation = req.url!.includes('generateContent') || req.url!.includes('streamGenerateContent');
  const cloudCode = req.url!.includes('v1internal') || req.url!.includes('daily-cloudcode');
  if (!cloudCodeRouting || !cloudCode || !generation) {
    forwardToGoogle(req, res, reqBody, nativeSubagent);
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close', cancel);
  void cloudCodeRouting
    .resolveForGeneration(req.headers, reqBody, controller.signal)
    .then((origin) => {
      if (!res.destroyed && !res.writableEnded) forwardToGoogle(req, res, reqBody, nativeSubagent, origin);
    })
    .catch(() => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Could not determine the native Cloud Code account route. Please retry.' } }));
    })
    .finally(() => res.off('close', cancel));
}

function forwardToGoogle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reqBody: Buffer,
  nativeSubagent?: NativeSubagentRouting,
  cloudCodeOrigin?: string,
): void {
  const isCloudCodeUrl = req.url!.includes('v1internal') || req.url!.includes('daily-cloudcode');
  const targetUrl = isCloudCodeUrl
    ? cloudCodeOrigin || cloudCodeRouting?.resolve(req.headers) || 'https://daily-cloudcode-pa.googleapis.com'
    : 'https://generativelanguage.googleapis.com';
  const parsedUrl = new URL(req.url!, targetUrl);

  const headers = forwardingHeaders(req.headers);
  headers['host'] = parsedUrl.host;
  headers['content-length'] = String(reqBody.length);

  const isGeneration = req.url!.includes('generateContent') || req.url!.includes('streamGenerateContent');
  const shouldBufferAndModify = isCloudCodeUrl && !isGeneration;
  if (shouldBufferAndModify) delete headers['accept-encoding'];
  if (nativeSubagent) headers['accept-encoding'] = 'identity';

  let nativeResponse: http.IncomingMessage | undefined;
  const failForwarding = (status: number, message: string) => {
    if (stoppingProxy || res.destroyed || res.writableEnded || res.socket?.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message } }));
  };

  const proxyReq = https.request(
    parsedUrl,
    { method: req.method, headers: headers as Record<string, string> },
    (proxyRes) => {
      if (nativeSubagent && isGeneration) {
        nativeResponse = proxyRes;
        const streamHint = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
        void forwardNativeGeneration(proxyRes, res, nativeSubagent, streamHint).catch(() =>
          failForwarding(502, 'Native generation forwarding failed.'),
        );
        return;
      }
      if (shouldBufferAndModify) {
        const responseChunks: Buffer[] = [];
        proxyRes.on('data', (chunk) => responseChunks.push(chunk));
        proxyRes.on('end', () => {
          const fullResBody = Buffer.concat(responseChunks);
          let text = fullResBody.toString('utf-8');
          if (proxyRes.headers['content-encoding'] === 'gzip') {
            try {
              const zlib = require('node:zlib');
              text = zlib.gunzipSync(fullResBody).toString('utf-8');
            } catch {
              text = fullResBody.toString('utf-8');
            }
          }
          if (cloudCodeRouting && parsedUrl.pathname === '/v1internal:loadCodeAssist') {
            try {
              cloudCodeRouting.observe(req.headers, proxyRes.statusCode || 500, JSON.parse(text));
            } catch {
              /* ignore */
            }
          }
          const proxyHost = req.headers.host || 'localhost';
          text = text.replace(/https:(\/\/)daily-cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
          text = text.replace(/https:(\/\/)cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
          text = text.replace(/https:(\/\/)generativelanguage\.googleapis\.com/g, `http:$1${proxyHost}`);
          const modifiedHeaders = forwardingHeaders(proxyRes.headers);
          delete modifiedHeaders['content-encoding'];
          const modifiedBuffer = Buffer.from(text, 'utf-8');
          modifiedHeaders['content-length'] = String(modifiedBuffer.length);
          res.writeHead(proxyRes.statusCode || 200, modifiedHeaders as Record<string, string>);
          res.end(modifiedBuffer);
        });
      } else {
        res.writeHead(proxyRes.statusCode || 200, forwardingHeaders(proxyRes.headers));
        proxyRes.pipe(res);
      }
    },
  );
  proxyReq.on('error', (err) => {
    if (nativeResponse) {
      nativeResponse.destroy(err);
      return;
    }
    failForwarding(502, 'Proxy forwarding failed: ' + err.message);
  });
  proxyReq.setTimeout(60_000, () => {
    if (nativeResponse) nativeResponse.destroy(new Error('Google API request timed out'));
    else failForwarding(504, 'Google API request timed out');
    proxyReq.destroy();
  });
  res.once('close', () => {
    if (!res.writableFinished) proxyReq.destroy();
  });
  trackUpstream(proxyReq);
  if (reqBody) proxyReq.write(reqBody);
  proxyReq.end();
}

async function resolveFileData(
  body: GeminiRequestBody,
  reqHeaders: Record<string, string | string[] | undefined>,
  downstream: http.ServerResponse,
): Promise<void> {
  const contents = body.contents;
  if (!contents) return;
  const authHeader = (reqHeaders['authorization'] || reqHeaders['Authorization'] || '') as string;
  for (const item of contents) {
    if (!item.parts) continue;
    for (let i = 0; i < item.parts.length; i++) {
      if (stoppingProxy || downstream.destroyed || downstream.writableEnded) return;
      const p = item.parts[i] as Record<string, unknown>;
      const fd = p.fileData as { mimeType?: string; fileUri?: string } | undefined;
      if (!fd?.fileUri) continue;
      if (
        (typeof fd.mimeType === 'string' && /^image\//i.test(fd.mimeType.trim())) ||
        /^data:image\//i.test(fd.fileUri)
      ) {
        continue;
      }
      try {
        const uri = fd.fileUri;
        let fileContent = '';
        if (uri.startsWith('file://')) {
          const fp = localFilePath(new URL(uri));
          if (fs.existsSync(fp)) fileContent = fs.readFileSync(fp, 'utf-8');
        } else if (authHeader && authenticatedGoogleFileUrl(uri)) {
          fileContent = await downloadFileContent(uri, authHeader);
        }
        if (fileContent) {
          (item.parts[i] as Record<string, unknown>) = { text: '[File content]:\n\n' + fileContent };
        }
      } catch (e) {
        log.warn('[Proxy] File resolve failed:', (e as Error).message);
      }
    }
  }
}

function downloadFileContent(url: string, authHeader: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const u = authenticatedGoogleFileUrl(url);
    if (!u) {
      reject(new Error('Authenticated file downloads require a Google API HTTPS URL'));
      return;
    }
    const request = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: { Authorization: authHeader }, timeout: 30_000 },
      (res) => {
        res.on('error', reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        let d = '';
        res.on('data', (c: Buffer) => (d += c.toString()));
        res.on('end', () => resolve(d));
      },
    );
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('File download timed out')));
    trackUpstream(request);
    request.end();
  });
}

function handleCustomModelRequest(
  res: http.ServerResponse,
  model: CustomModel,
  body: GeminiRequestBody,
  isStream: boolean,
  cloudEnvelope = true,
): void {
  if (res.destroyed || res.writableEnded || rejectDuringShutdown(res)) return;
  void runCustomModelRequest(res, model, body as import('./proxy/requestOptions').GeminiBody, isStream, loadCustomModels(), cloudEnvelope);
}

interface ProtoField {
  tag: number;
  wireType: number;
  fieldNum: number;
  value: number | Buffer | ProtoField[];
}

function readVarint(buf: Buffer, offset: number): { value: number; bytes: number } {
  let result = 0;
  let shift = 0;
  let bytes = 0;
  while (offset + bytes < buf.length) {
    const byte = buf[offset + bytes];
    result |= (byte & 0x7f) << shift;
    bytes++;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return { value: result >>> 0, bytes };
}

function encodeVarint(value: number): Buffer {
  const parts: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    parts.push(b);
  } while (v !== 0);
  return Buffer.from(parts);
}

function parseProto(buf: Buffer, offset: number, end: number): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = offset;
  while (pos < end) {
    const tagVarint = readVarint(buf, pos);
    const tag = tagVarint.value;
    const wireType = tag & 0x07;
    const fieldNum = tag >>> 3;
    pos += tagVarint.bytes;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      fields.push({ tag, wireType, fieldNum, value: v.value });
      pos += v.bytes;
    } else if (wireType === 2) {
      const lenVarint = readVarint(buf, pos);
      pos += lenVarint.bytes;
      const len = lenVarint.value;
      const children = parseProto(buf, pos, pos + len);
      fields.push({ tag, wireType, fieldNum, value: children.length > 0 ? children : buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 1) {
      fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 5) {
      fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function encodeProtoBuf(fields: { tag: number; value: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const field of fields) {
    parts.push(encodeVarint(field.tag), encodeVarint(field.value.length), field.value);
  }
  return Buffer.concat(parts);
}

function findModelEntryFieldTag(fields: ProtoField[]): number | null {
  const tagCounts = new Map<number, number>();
  for (const f of fields) if (f.wireType === 2) tagCounts.set(f.tag, (tagCounts.get(f.tag) || 0) + 1);
  let bestTag: number | null = null;
  let bestCount = 0;
  for (const [tag, count] of tagCounts) {
    if (count > bestCount) {
      bestCount = count;
      bestTag = tag;
    }
  }
  return bestTag;
}

function extractFieldMapping(entry: ProtoField[]): Map<number, 'string' | 'varint' | 'bytes'> {
  const mapping = new Map<number, 'string' | 'varint' | 'bytes'>();
  for (const f of entry) {
    if (f.wireType === 2 && Buffer.isBuffer(f.value)) mapping.set(f.fieldNum, 'string');
    else if (f.wireType === 0) mapping.set(f.fieldNum, 'varint');
    else if (f.wireType === 2 && Array.isArray(f.value)) mapping.set(f.fieldNum, 'bytes');
  }
  return mapping;
}

function encodeModelEntryForGetModels(
  name: string,
  displayName: string,
  mapping: Map<number, 'string' | 'varint' | 'bytes'>,
): Buffer {
  const fields: { tag: number; value: Buffer }[] = [];
  for (const [fieldNum, protoType] of mapping) {
    if (protoType === 'string') {
      const tag = (fieldNum << 3) | 2;
      fields.push({
        tag,
        value: fieldNum === 1 ? Buffer.from(name, 'utf-8') : fieldNum === 2 ? Buffer.from(displayName, 'utf-8') : Buffer.alloc(0),
      });
    } else if (protoType === 'varint') {
      fields.push({ tag: (fieldNum << 3) | 0, value: encodeVarint(0) });
    } else {
      fields.push({ tag: (fieldNum << 3) | 2, value: Buffer.alloc(0) });
    }
  }
  return encodeProtoBuf(fields);
}

function handleGetAvailableModelsProxy(res: http.ServerResponse, reqBody: Buffer, lsUrl: string): void {
  const lsParsed = languageServerModelsUrl(lsUrl, currentLanguageServerPort());
  if (!lsParsed) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'URL must target the active local language server model-list endpoint' } }));
    return;
  }
  const client = lsParsed.protocol === 'https:' ? https : http;
  const lsReq = client.request(
    {
      method: 'POST',
      hostname: lsParsed.hostname,
      port: lsParsed.port || (lsParsed.protocol === 'https:' ? '443' : '80'),
      path: lsParsed.pathname + lsParsed.search,
      headers: {
        'Content-Type': 'application/grpc-web+proto',
        Accept: 'application/grpc-web+proto',
        'Content-Length': String(reqBody.length),
      },
      rejectUnauthorized: false,
    },
    (lsRes) => {
      const chunks: Buffer[] = [];
      lsRes.on('data', (chunk: Buffer) => chunks.push(chunk));
      lsRes.on('end', () => {
        const responseBuf = Buffer.concat(chunks);
        const customModels = loadCustomModels();
        const identities = modelIdentities(customModels);
        let modifiedBuf = responseBuf;
        if (customModels.length > 0 && responseBuf.length > 6) {
          try {
            const flags = responseBuf[0];
            const msgLen = responseBuf.readUInt32BE(1);
            if (5 + msgLen <= responseBuf.length) {
              const msgBody = responseBuf.subarray(5, 5 + msgLen);
              const parsed = parseProto(msgBody, 0, msgBody.length);
              const modelTag = findModelEntryFieldTag(parsed);
              if (modelTag !== null) {
                const sampleEntry = parsed.find((f) => f.tag === modelTag && Array.isArray(f.value));
                if (sampleEntry && Array.isArray(sampleEntry.value)) {
                  const fieldMapping = extractFieldMapping(sampleEntry.value);
                  const newParts: Buffer[] = [msgBody];
                  for (const m of customModels) {
                    const placeholderId = identities.get(m.name)?.placeholderId;
                    if (!placeholderId) continue;
                    const label = fallbackModelDisplayName(m);
                    const entry = encodeModelEntryForGetModels('models/' + placeholderId, label, fieldMapping);
                    newParts.push(encodeVarint(modelTag), encodeVarint(entry.length), entry);
                  }
                  const newMsgBody = Buffer.concat(newParts);
                  const newHeader = Buffer.alloc(5);
                  newHeader[0] = flags;
                  newHeader.writeUInt32BE(newMsgBody.length, 1);
                  modifiedBuf = Buffer.concat([newHeader, newMsgBody]);
                }
              }
            }
          } catch (err) {
            log.error('[Proxy] Failed to inject models into GetAvailableModels:', err);
          }
        }
        res.writeHead(lsRes.statusCode || 200, {
          'Content-Type': 'application/grpc-web+proto',
          'Content-Length': String(modifiedBuf.length),
        });
        res.end(modifiedBuf);
      });
      lsRes.on('error', () => {
        if (!stoppingProxy && !res.destroyed && !res.headersSent) {
          res.writeHead(502);
          res.end();
        }
      });
    },
  );
  lsReq.setTimeout(30_000, () => {
    lsReq.destroy();
    if (!res.headersSent) {
      res.writeHead(504);
      res.end();
    }
  });
  lsReq.on('error', () => {
    if (!stoppingProxy && !res.destroyed && !res.headersSent) {
      res.writeHead(502);
      res.end();
    }
  });
  trackUpstream(lsReq);
  lsReq.write(reqBody);
  lsReq.end();
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  let requestUrl: URL;
  try {
    req.url = (req.url || '/').replace(/^.*\/dummy_path_padding/, '').replace(/\/v1internal\/x{7}/, '');
    if (!req.url.startsWith('/') || /^[\\/]{2}/.test(req.url)) throw new Error('Invalid target');
    requestUrl = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid request target' } }));
    return;
  }

  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    const memUsage = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'agy-xingchi',
        uptime: process.uptime(),
        port: proxyPort,
        memory: { rssMB: Math.round(memUsage.rss / 1024 / 1024) },
        state: {
          activeStreamContexts: activeStreamContexts.size,
          modelToolCallIds: modelToolCallIds.size,
          translatedToolCalls: translatedToolCalls.size,
          modelReasoningContent: modelReasoningContent.size,
        },
      }),
    );
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getProxyMetrics()));
    return;
  }

  const MAX_BODY_SIZE = 100 * 1024 * 1024;
  let bodyLength = 0;
  let bodyRejected = false;
  const bodyChunks: Buffer[] = [];
  req.on('data', (chunk) => {
    bodyLength += chunk.length;
    if (bodyLength > MAX_BODY_SIZE) {
      if (!bodyRejected) {
        bodyRejected = true;
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ error: { message: 'Request body exceeds 100MB limit' } }));
        }
        req.destroy();
      }
      return;
    }
    bodyChunks.push(chunk);
  });
  req.on('end', () => {
    if (bodyRejected || rejectDuringShutdown(res)) return;
    const fullBody = Buffer.concat(bodyChunks);
    const bodyStr = fullBody.toString('utf-8');

    if (req.url!.startsWith('/GetAvailableModels')) {
      const lsUrl = new URL(req.url!, 'http://127.0.0.1').searchParams.get('ls');
      if (lsUrl) handleGetAvailableModelsProxy(res, fullBody, lsUrl);
      else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing ls parameter' }));
      }
      return;
    }

    if (req.url!.includes('/v1internal:fetchAvailableModels')) {
      const routing = cloudCodeRouting;
      if (!routing) {
        forwardCloudCodeCatalog(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com');
        return;
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      void routing
        .resolveForGeneration(req.headers, fullBody, controller.signal)
        .catch(() => routing.resolve(req.headers))
        .then((origin) => {
          res.off('close', cancel);
          if (!res.destroyed && !res.writableEnded) forwardCloudCodeCatalog(req, res, fullBody, origin);
        });
      return;
    }

    if (req.url!.includes('/v1internal:listExperiments')) {
      const roleIds = optedInOrchestratorRoleIds();
      if (roleIds.orchestrators.length > 0 || roleIds.executors.length > 0) {
        const routing = cloudCodeRouting;
        if (!routing) {
          forwardCloudCodeExperiments(req, res, fullBody, 'https://daily-cloudcode-pa.googleapis.com', roleIds);
          return;
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        void routing
          .resolveForGeneration(req.headers, fullBody, controller.signal)
          .catch(() => routing.resolve(req.headers))
          .then((origin) => {
            res.off('close', cancel);
            if (!res.destroyed && !res.writableEnded) forwardCloudCodeExperiments(req, res, fullBody, origin, roleIds);
          });
        return;
      }
    }

    if (req.method === 'GET' && (req.url!.endsWith('/models') || req.url!.includes('/models?'))) {
      const parsedUrl = new URL(req.url!, 'https://generativelanguage.googleapis.com');
      const mdlHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
      mdlHeaders['host'] = 'generativelanguage.googleapis.com';
      delete mdlHeaders['connection'];
      delete mdlHeaders['accept-encoding'];
      const googleReq = https.request(parsedUrl, { method: 'GET', headers: mdlHeaders as Record<string, string> }, (googleRes) => {
        let googleBody = '';
        googleRes.on('data', (chunk) => (googleBody += chunk));
        googleRes.on('end', () => {
          const customModels = loadCustomModels();
          const mappedCustom = customModels.map((m) => ({
            name: m.name,
            version: '1.0',
            displayName: m.displayName,
            description: m.description,
            ...getAdvertisedModelCapabilities(m),
            inputTokenLimit: detectModelCapabilities(m).maxTokens,
            outputTokenLimit: detectModelCapabilities(m).maxOutputTokens,
            supportedGenerationMethods: ['generateContent', 'countTokens'],
          }));
          try {
            const googleJson = JSON.parse(googleBody) as { models?: unknown[] };
            googleJson.models = googleJson.models ? [...mappedCustom, ...googleJson.models] : mappedCustom;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(googleJson));
          } catch {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: mappedCustom }));
          }
        });
      });
      googleReq.setTimeout(30_000, () => googleReq.destroy());
      googleReq.on('error', () => {
        if (stoppingProxy || res.destroyed || res.writableEnded) return;
        const customModels = loadCustomModels();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: customModels.map((m) => ({
              name: m.name,
              displayName: m.displayName,
              description: m.description,
              ...getAdvertisedModelCapabilities(m),
              supportedGenerationMethods: ['generateContent'],
            })),
          }),
        );
      });
      trackUpstream(googleReq);
      googleReq.end();
      return;
    }

    const isCloudCodeStream =
      req.url!.includes('/v1internal:streamGenerateContent') || req.url!.includes('/v1internal:generateContent');
    if (req.method === 'POST' && isCloudCodeStream) {
      try {
        const reqJson = JSON.parse(bodyStr) as Record<string, unknown>;
        const modelName = reqJson.model;
        const modelId = reqJson.modelId ?? reqJson.model_id;
        const customModels = loadCustomModels();
        const actualGeminiBody = { ...((reqJson.request || reqJson) as GeminiRequestBody) };
        if (typeof reqJson.sessionId === 'string') actualGeminiBody.sessionId = reqJson.sessionId;
        if (typeof reqJson.conversationId === 'string') actualGeminiBody.conversationId = reqJson.conversationId;
        if (!actualGeminiBody.labels && reqJson.labels && typeof reqJson.labels === 'object') {
          actualGeminiBody.labels = reqJson.labels as Record<string, unknown>;
        }
        const requestedCustomModel = matchCustomModel(customModels, modelName, modelId);
        const prepared = subagentRouting.prepareRequest(
          actualGeminiBody,
          (selector) => resolveConfiguredSubagentModel(customModels, selector)?.name,
          requestedCustomModel?.name,
        );
        const matchedCustomModel = prepared.modelName
          ? resolveConfiguredSubagentModel(customModels, prepared.modelName)
          : requestedCustomModel;
        if (matchedCustomModel) {
          const isStream = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
          void resolveFileData(
            prepared.body as GeminiRequestBody,
            req.headers as Record<string, string | string[] | undefined>,
            res,
          ).then(() => {
            handleCustomModelRequest(res, matchedCustomModel, prepared.body as GeminiRequestBody, isStream);
          });
          return;
        }
        const nativeBody = {
          ...((reqJson.request || reqJson) as Record<string, unknown>),
          contents: prepared.body.contents,
          tools: prepared.body.tools,
        };
        const forwarded = reqJson.request ? { ...reqJson, request: nativeBody } : { ...reqJson, ...nativeBody };
        proxyToGoogle(
          req,
          res,
          Buffer.from(JSON.stringify(forwarded)),
          hasSubagentTool(actualGeminiBody)
            ? { context: prepared.context, resolve: (selector) => resolveConfiguredSubagentModel(customModels, selector)?.name }
            : undefined,
        );
        return;
      } catch (err) {
        res.writeHead(err instanceof SubagentRoutingError ? err.status : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err instanceof SubagentRoutingError ? err.message : 'Invalid Cloud Code generation request body' } }));
        return;
      }
    }

    const generateMatch = req.url!.match(/\/(?:v1|v1beta)\/(models\/[^:]+):generateContent/);
    const streamMatch = req.url!.match(/\/(?:v1|v1beta)\/(models\/[^:]+):streamGenerateContent/);
    if (req.method === 'POST' && (generateMatch || streamMatch)) {
      let matchedModelName: string;
      try {
        matchedModelName = decodeURIComponent((generateMatch || streamMatch)![1]);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid model URL encoding' } }));
        return;
      }
      const customModels = loadCustomModels();
      try {
        const geminiBody = JSON.parse(bodyStr) as GeminiRequestBody;
        const requestedCustomModel = matchCustomModel(customModels, matchedModelName);
        const prepared = subagentRouting.prepareRequest(
          geminiBody,
          (selector) => resolveConfiguredSubagentModel(customModels, selector)?.name,
          requestedCustomModel?.name,
        );
        const matchedCustomModel = prepared.modelName
          ? resolveConfiguredSubagentModel(customModels, prepared.modelName)
          : requestedCustomModel;
        if (matchedCustomModel) {
          void resolveFileData(
            prepared.body as GeminiRequestBody,
            req.headers as Record<string, string | string[] | undefined>,
            res,
          ).then(() => {
            handleCustomModelRequest(res, matchedCustomModel, prepared.body as GeminiRequestBody, !!streamMatch, false);
          });
          return;
        }
        proxyToGoogle(
          req,
          res,
          Buffer.from(JSON.stringify({ ...geminiBody, contents: prepared.body.contents, tools: prepared.body.tools })),
          hasSubagentTool(geminiBody)
            ? { context: prepared.context, resolve: (selector) => resolveConfiguredSubagentModel(customModels, selector)?.name }
            : undefined,
        );
        return;
      } catch (e) {
        res.writeHead(e instanceof SubagentRoutingError ? e.status : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: e instanceof SubagentRoutingError ? e.message : 'Invalid JSON request body' } }));
        return;
      }
    }

    proxyToGoogle(req, res, fullBody);
  });
}

export async function startProxy(options: ProxyStartOptions = {}): Promise<number> {
  if (stoppingProxy) await stoppingProxy;
  if (server?.listening && proxyPort) return proxyPort;
  if (startingProxy) return startingProxy;
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)) {
    throw new Error('Proxy port must be an integer between 1 and 65535');
  }
  serviceDataDirectory = options.dataDirectory ? path.resolve(options.dataDirectory) : undefined;
  languageServerRoutingEnabled = options.allowLanguageServerRouting !== false;
  shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  cloudCodeRouting = options.ideCloudCodeRouting ? new CloudCodeRouting() : undefined;

  let requiredPort = options.port;
  if (requiredPort === undefined) {
    try {
      requiredPort = getRequiredProxyPort(require('electron').app.getAppPath());
    } catch {
      requiredPort = undefined;
    }
  }

  const newServer = http.createServer((req, res) => {
    if (!guardLoopbackRequest(req, res, currentLanguageServerPort())) return;
    if (rejectDuringShutdown(res)) return;
    if (!options.handleManagement?.(req, res)) handleRequest(req, res);
  });
  server = newServer;
  startCleanupInterval();
  startingProxy = listenProxy(newServer, requiredPort ?? 50999, requiredPort === undefined)
    .then((port) => {
      proxyPort = port;
      log.info(`[Proxy] Server listening on http://127.0.0.1:${proxyPort}`);
      return proxyPort;
    })
    .catch((error) => {
      stopCleanupInterval();
      server = null;
      proxyPort = 0;
      log.error('[Proxy] Startup failed:', error);
      throw error;
    })
    .finally(() => {
      startingProxy = null;
    });
  return startingProxy;
}

export function stopProxy(): Promise<void> {
  if (stoppingProxy) return stoppingProxy;
  stoppingProxy = (async () => {
    if (startingProxy) {
      try {
        await startingProxy;
      } catch {
        // ignore
      }
    }
    stopCleanupInterval();
    stopCustomRequests();
    cloudCodeRouting?.clear();
    if (server) {
      const closingServer = server;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          closingServer.closeAllConnections();
          stopUpstreams();
        }, shutdownGraceMs);
        timer.unref();
        closingServer.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    stopUpstreams();
    subagentRouting.clear();
    server = null;
    proxyPort = 0;
  })().finally(() => {
    stoppingProxy = null;
  });
  return stoppingProxy;
}

export function getProxyPort(): number {
  return proxyPort;
}
