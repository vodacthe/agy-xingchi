import * as http from 'node:http';
import * as https from 'node:https';
import { ModelStore, ModelEntry, SecretCodec, decodeSecret, isMaskedSecret, redactModel } from './modelStore';
import { PROVIDERS, resolveApiFormat, type ApiFormat } from './providers';
import { runGenerationProbe } from './generationProbe';
import type { CustomModel } from './proxy';
import {
  XINGCHI_API_URL,
  buildXingchiModel,
  buildXingchiModels,
  fetchXingchiModels,
  fetchXingchiQuota,
  formatXingchiDisplayName,
  inferXingchiApiFormat,
  isXingchiUrl,
  type DiscoveredXingchiModel,
  type XingchiQuota,
} from './xingchi';
import {
  buildBeeknoeeModel,
  buildBeeknoeeModels,
  fetchBeeknoeeModels,
  formatBeeknoeeDisplayName,
  inferBeeknoeeApiFormat,
  isBeeknoeeUrl,
  sortBeeknoeeModels,
  type DiscoveredBeeknoeeModel,
} from './beeknoee';

export interface ProbeParams {
  name?: string;
  provider: string;
  apiUrl: string;
  apiKey?: string;
  apiFormat?: 'openai' | 'responses' | 'anthropic';
  externalModelName?: string;
  allowUnauthorized?: boolean;
  customHeaders?: Record<string, string>;
}

export function checkedUrl(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) URL without embedded credentials');
  }
  url.hash = '';
  return url;
}

/** Small bounded JSON GET requests; no credential forwarding across redirects. */
export function requestJson(
  urlValue: string,
  headers: Record<string, string> = {},
  allowUnauthorized = false,
): Promise<{ status: number; data: unknown }> {
  const url = checkedUrl(urlValue);
  return new Promise((resolve, reject) => {
    let completed = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error, value?: { status: number; data: unknown }) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        rejectUnauthorized: !allowUnauthorized,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) {
            finish(new Error('Response exceeds 2 MB'));
            req.destroy();
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('Server closed the response early')));
        res.on('end', () => {
          const status = res.statusCode || 502;
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            finish(undefined, { status, data: text ? JSON.parse(text) : {} });
          } catch {
            finish(undefined, { status, data: null });
          }
        });
      },
    );
    timer = setTimeout(() => {
      finish(new Error('Connection timed out after 30 seconds'));
      req.destroy();
    }, 30000);
    req.on('error', (error) => finish(error));
    req.end();
  });
}

/** Small bounded text GET requests (for public catalog pages); no credentials forwarded. */
export function requestText(urlValue: string): Promise<{ status: number; text: string }> {
  const url = checkedUrl(urlValue);
  if (url.protocol !== 'https:') throw new Error('Catalog pages must use HTTPS');
  return new Promise((resolve, reject) => {
    let completed = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error, value?: { status: number; text: string }) => {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: { Accept: 'text/html,application/xhtml+xml' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 6 * 1024 * 1024) {
            finish(new Error('Response exceeds 6 MB'));
            req.destroy();
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('Server closed the response early')));
        res.on('end', () => {
          finish(undefined, {
            status: res.statusCode || 502,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    timer = setTimeout(() => {
      finish(new Error('Connection timed out after 15 seconds'));
      req.destroy();
    }, 15000);
    req.on('error', (error) => finish(error));
    req.end();
  });
}

function statusError(status: number): string {
  const messages: Record<number, string> = {
    401: 'Authentication rejected — check the API key',
    403: 'Access denied — check provider permissions',
    404: 'Model listing endpoint not found — check the API URL',
    405: 'Provider does not support model listing',
    429: 'Rate limited — check provider quota and retry later',
  };
  return `${messages[status] || 'Provider request failed'} (HTTP ${status})`;
}

export function createModelManager(
  directory: string,
  codec: SecretCodec,
  overrides: Partial<{
    requestJson: typeof requestJson;
    requestText: typeof requestText;
    runGenerationProbe: typeof runGenerationProbe;
  }> = {},
) {
  const dependencies = {
    requestJson,
    requestText,
    runGenerationProbe,
    ...overrides,
  };
  const store = new ModelStore(`${directory.replace(/[\\/]+$/, '')}/custom_models.json`, codec);

  function resolveProbe(input: ProbeParams): ProbeParams {
    const stored = input.name ? store.read().find((model) => model.name === input.name) : undefined;
    const model = { ...(stored || {}), ...input } as ProbeParams;
    if (!model.apiUrl) model.apiUrl = XINGCHI_API_URL;
    if (
      stored &&
      (stored.provider !== model.provider || checkedUrl(stored.apiUrl).origin !== checkedUrl(model.apiUrl).origin)
    ) {
      if (
        (stored.apiKey &&
          stored.apiKey !== 'none' &&
          (!input.apiKey || isMaskedSecret(input.apiKey) || input.apiKey === stored.apiKey)) ||
        Object.values(model.customHeaders || {}).some(isMaskedSecret)
      ) {
        throw new Error('Enter fresh credentials when changing the provider or server address');
      }
    }
    if (isMaskedSecret(model.apiKey) || model.apiKey === undefined) model.apiKey = stored?.apiKey;
    if (isMaskedSecret(model.apiKey)) throw new Error('Enter an API key or select a saved model');
    model.apiKey = decodeSecret(model.apiKey, codec);
    const savedHeaders = (stored?.customHeaders || {}) as Record<string, string>;
    model.customHeaders = Object.fromEntries(
      Object.entries(model.customHeaders || {}).map(([key, value]) => {
        const saved = isMaskedSecret(value) || value === savedHeaders[key];
        const resolved = isMaskedSecret(value) ? savedHeaders[key] : value;
        if (!resolved || isMaskedSecret(resolved)) throw new Error(`Enter a value for header ${key}`);
        return [key, saved && stored?.encryptedHeaders ? decodeSecret(resolved, codec) : resolved];
      }),
    );
    return model;
  }

  function resolveXingchiKey(explicitKey?: string): string {
    const trimmed = typeof explicitKey === 'string' ? explicitKey.trim() : '';
    if (trimmed && !isMaskedSecret(trimmed)) return trimmed;
    const savedXingchi = store.read().find((entry) => entry.apiKey && isXingchiUrl(entry.apiUrl));
    if (!savedXingchi?.apiKey) throw new Error('Xingchi API key is required.');
    const key = decodeSecret(savedXingchi.apiKey, codec);
    if (!key) throw new Error('Xingchi API key is required.');
    return key;
  }

  function resolveBeeknoeeKey(explicitKey?: string): string {
    const trimmed = typeof explicitKey === 'string' ? explicitKey.trim() : '';
    if (trimmed && !isMaskedSecret(trimmed)) return trimmed;
    const savedBeeknoee = store.read().find((entry) => entry.apiKey && isBeeknoeeUrl(entry.apiUrl));
    if (!savedBeeknoee?.apiKey) throw new Error('Beeknoee API key is required.');
    const key = decodeSecret(savedBeeknoee.apiKey, codec);
    if (!key) throw new Error('Beeknoee API key is required.');
    return key;
  }

  async function discoverModels(input: ProbeParams) {
    const model = resolveProbe(input);
    if (isXingchiUrl(model.apiUrl)) {
      const models = await fetchXingchiModels(model.apiKey || '', dependencies.requestJson);
      return { success: true, models, status: 200 };
    }
    const format = resolveApiFormat(model.provider, model.apiFormat);
    const headers: Record<string, string> = {};
    if (format === 'anthropic') {
      headers['anthropic-version'] = '2023-06-01';
      if (model.apiKey) headers['x-api-key'] = model.apiKey;
    } else if (model.apiKey) {
      headers.Authorization = `Bearer ${model.apiKey}`;
    }
    const listUrl = checkedUrl(model.apiUrl);
    listUrl.pathname = listUrl.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses|messages)$/, '') || '/v1';
    if (!listUrl.pathname.endsWith('/models')) listUrl.pathname = `${listUrl.pathname.replace(/\/+$/, '')}/models`;
    const response = await dependencies.requestJson(listUrl.toString(), headers, model.allowUnauthorized);
    if (response.status < 200 || response.status >= 300) {
      throw Object.assign(new Error(statusError(response.status)), { status: response.status });
    }
    const list = Array.isArray((response.data as { data?: unknown[] })?.data)
      ? (response.data as { data: { id?: string }[] }).data
      : [];
    return {
      success: true,
      models: list
        .map((item) => (typeof item?.id === 'string' ? item.id : ''))
        .filter(Boolean)
        .map((id) => ({ id, displayName: id })),
      status: response.status,
    };
  }

  return {
    store,
    presets: () => PROVIDERS,
    saveModel(input: ModelEntry & { originalName?: string; copyFrom?: string }) {
      store.save(input);
      return { success: true };
    },
    async syncXingchi(input: { apiKey?: string; models?: string[] } = {}) {
      const apiKey = resolveXingchiKey(input.apiKey);
      let discovered: DiscoveredXingchiModel[] = [];
      const explicitIds = Array.isArray(input.models)
        ? input.models.map((item) => item.trim()).filter(Boolean)
        : [];
      if (explicitIds.length > 0) {
        try {
          const catalog = await fetchXingchiModels(apiKey, dependencies.requestJson);
          const byId = new Map(catalog.map((item) => [item.id, item]));
          discovered = explicitIds.map((id) => {
            const match = byId.get(id);
            if (match) return match;
            const apiFormat = inferXingchiApiFormat(id);
            return {
              id,
              displayName: `Xingchi · ${id}`,
              apiFormat,
              supportsVision: true,
              supportsThinking: true,
              ...(apiFormat === 'responses' ? { reasoningEffort: 'high' as const } : {}),
            };
          });
        } catch {
          discovered = explicitIds.map((id) => {
            const apiFormat = inferXingchiApiFormat(id);
            return {
              id,
              displayName: `Xingchi · ${id}`,
              apiFormat,
              supportsVision: true,
              supportsThinking: true,
              ...(apiFormat === 'responses' ? { reasoningEffort: 'high' as const } : {}),
            };
          });
        }
      } else {
        discovered = await fetchXingchiModels(apiKey, dependencies.requestJson);
      }
      if (!discovered.length) {
        throw new Error('XingchiAPI returned no models for this API key.');
      }

      const existing = store.read();
      const existingByExternal = new Map(
        existing
          .filter((entry) => entry.provider === 'xingchi' || isXingchiUrl(entry.apiUrl))
          .map((entry) => [entry.externalModelName, entry]),
      );

      const xingchiEntries = buildXingchiModels(apiKey, discovered).map((entry) => {
        const previous = existingByExternal.get(entry.externalModelName);
        if (!previous) return entry;
        let customHeaders: Record<string, string> | undefined;
        if (previous.customHeaders && typeof previous.customHeaders === 'object') {
          try {
            customHeaders = Object.fromEntries(
              Object.entries(previous.customHeaders).map(([key, value]) => [
                key,
                previous.encryptedHeaders ? decodeSecret(String(value), codec) : String(value),
              ]),
            );
          } catch {
            // Skip unreadable headers across runtimes.
          }
        }
        return {
          ...entry,
          enabled: previous.enabled ?? true,
          ...(previous.displayName ? { displayName: previous.displayName } : {}),
          ...(previous.nativeRoles ? { nativeRoles: previous.nativeRoles } : {}),
          ...(previous.reasoningEffort ? { reasoningEffort: previous.reasoningEffort } : {}),
          ...(previous.contextWindow ? { contextWindow: previous.contextWindow } : {}),
          ...(previous.maxOutputTokens ? { maxOutputTokens: previous.maxOutputTokens } : {}),
          ...(customHeaders && Object.keys(customHeaders).length ? { customHeaders } : {}),
        };
      });

      store.replaceMatching(
        (entry) => entry.provider !== 'beeknoee' && entry.provider !== 'custom' && !isBeeknoeeUrl(entry.apiUrl),
        xingchiEntries,
      );

      let quota: XingchiQuota | undefined;
      try {
        quota = await fetchXingchiQuota(apiKey, dependencies.requestJson);
      } catch {
        // Usage endpoint may lag or be disabled for a specific key; model sync stays valid.
      }

      return {
        success: true,
        count: xingchiEntries.length,
        models: xingchiEntries.map(redactModel),
        ...(quota ? { quota } : {}),
      };
    },
    addXingchiModel(input: {
      modelId: string;
      displayName?: string;
      apiFormat?: ApiFormat;
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      apiKey?: string;
    }) {
      const modelId = typeof input?.modelId === 'string' ? input.modelId.replace(/^models\//, '').trim() : '';
      if (!modelId) throw new Error('Enter a model ID');
      const apiKey = resolveXingchiKey(input?.apiKey);
      const apiFormat = input?.apiFormat || inferXingchiApiFormat(modelId);
      const supportsThinking =
        apiFormat === 'responses' ||
        /(?:thinking|reason|claude-3-7|claude-sonnet-4|claude-opus-4|deepseek-r1)/i.test(modelId);
      const entry = buildXingchiModel(
        apiKey,
        {
          id: modelId,
          displayName: formatXingchiDisplayName(modelId),
          apiFormat,
          supportsVision: true,
          supportsThinking,
          ...(input?.reasoningEffort
            ? {}
            : supportsThinking && apiFormat === 'responses'
              ? { reasoningEffort: 'high' }
              : {}),
        },
        input?.displayName,
      );
      if (input?.reasoningEffort) entry.reasoningEffort = input.reasoningEffort;
      store.save(entry);
      return { success: true, model: redactModel(entry) };
    },
    async syncBeeknoee(input: { apiKey?: string; models?: string[] } = {}) {
      const apiKey = resolveBeeknoeeKey(input.apiKey);
      let discovered: DiscoveredBeeknoeeModel[] = [];
      const explicitIds = Array.isArray(input.models)
        ? input.models.map((item) => item.trim()).filter(Boolean)
        : [];
      if (explicitIds.length > 0) {
        try {
          const catalog = await fetchBeeknoeeModels(apiKey, dependencies.requestJson, dependencies.requestText);
          const byId = new Map(catalog.map((item) => [item.id, item]));
          discovered = sortBeeknoeeModels(
            explicitIds.map((id) => {
              const match = byId.get(id);
              if (match) return match;
              const apiFormat = inferBeeknoeeApiFormat(id);
              return {
                id,
                displayName: formatBeeknoeeDisplayName(id),
                apiFormat,
                supportsVision: true,
                supportsThinking: true,
                reasoningEffort: 'high' as const,
                isFree: id.toLowerCase().endsWith(':free'),
              };
            }),
          );
        } catch {
          discovered = sortBeeknoeeModels(
            explicitIds.map((id) => {
              const apiFormat = inferBeeknoeeApiFormat(id);
              return {
                id,
                displayName: formatBeeknoeeDisplayName(id),
                apiFormat,
                supportsVision: true,
                supportsThinking: true,
                reasoningEffort: 'high' as const,
                isFree: id.toLowerCase().endsWith(':free'),
              };
            }),
          );
        }
      } else {
        discovered = await fetchBeeknoeeModels(apiKey, dependencies.requestJson, dependencies.requestText);
      }
      if (!discovered.length) {
        throw new Error('Beeknoee returned no models for this API key.');
      }

      const existing = store.read();
      const existingByExternal = new Map(
        existing
          .filter((entry) => entry.provider === 'beeknoee' || isBeeknoeeUrl(entry.apiUrl))
          .map((entry) => [entry.externalModelName, entry]),
      );

      const beeknoeeEntries = sortBeeknoeeModels(
        buildBeeknoeeModels(apiKey, discovered).map((entry) => {
          const previous = existingByExternal.get(entry.externalModelName);
          if (!previous) return entry;
          let customHeaders: Record<string, string> | undefined;
          if (previous.customHeaders && typeof previous.customHeaders === 'object') {
            try {
              customHeaders = Object.fromEntries(
                Object.entries(previous.customHeaders).map(([key, value]) => [
                  key,
                  previous.encryptedHeaders ? decodeSecret(String(value), codec) : String(value),
                ]),
              );
            } catch {
              // Skip unreadable headers across runtimes.
            }
          }
          return {
            ...entry,
            enabled: previous.enabled ?? true,
            ...(previous.displayName ? { displayName: previous.displayName } : {}),
            ...(previous.nativeRoles ? { nativeRoles: previous.nativeRoles } : {}),
            ...(previous.reasoningEffort ? { reasoningEffort: previous.reasoningEffort } : {}),
            ...(previous.contextWindow ? { contextWindow: previous.contextWindow } : {}),
            ...(previous.maxOutputTokens ? { maxOutputTokens: previous.maxOutputTokens } : {}),
            ...(customHeaders && Object.keys(customHeaders).length ? { customHeaders } : {}),
          };
        }),
      );

      store.replaceMatching(
        (entry) => entry.provider === 'beeknoee' || isBeeknoeeUrl(entry.apiUrl),
        beeknoeeEntries,
      );

      return {
        success: true,
        count: beeknoeeEntries.length,
        models: beeknoeeEntries.map(redactModel),
      };
    },
    addBeeknoeeModel(input: {
      modelId: string;
      displayName?: string;
      apiFormat?: ApiFormat;
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
      apiKey?: string;
      contextWindow?: number;
      supportsVision?: boolean;
      supportsThinking?: boolean;
    }) {
      const modelId = typeof input?.modelId === 'string' ? input.modelId.replace(/^models\//, '').trim() : '';
      if (!modelId) throw new Error('Enter a model ID');
      const apiKey = resolveBeeknoeeKey(input?.apiKey);
      const apiFormat = input?.apiFormat || inferBeeknoeeApiFormat(modelId);
      const supportsThinking =
        input?.supportsThinking ??
        /(?:thinking|reason|deepseek-v4|r1|claude|gemini)/i.test(modelId);
      const entry = buildBeeknoeeModel(
        apiKey,
        {
          id: modelId,
          displayName: formatBeeknoeeDisplayName(modelId),
          apiFormat,
          supportsVision: input?.supportsVision ?? true,
          supportsThinking,
          ...(input?.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
          ...(!input?.reasoningEffort && supportsThinking ? { reasoningEffort: 'high' } : {}),
        },
        input?.displayName,
      );
      if (input?.reasoningEffort) entry.reasoningEffort = input.reasoningEffort;
      store.save(entry);
      return { success: true, model: redactModel(entry) };
    },
    async getModelQuota(name?: string) {
      const entries = store.read();
      const model = name
        ? entries.find((entry) => entry.name === name)
        : entries.find((entry) => entry.enabled !== false && isXingchiUrl(entry.apiUrl) && entry.apiKey);
      if (!model) throw new Error(name ? 'Saved model no longer exists' : 'No Xingchi model configured yet.');
      const url = checkedUrl(model.apiUrl);
      if (!isXingchiUrl(url.toString())) {
        throw new Error('Budget quota is only supported for Xingchi');
      }
      const key = decodeSecret(model.apiKey, codec);
      if (!key) throw new Error('Xingchi API key is required');
      const quota = await fetchXingchiQuota(key, dependencies.requestJson);
      return { success: true, quota };
    },
    discoverModels,
    async testModel(input: ProbeParams) {
      const result = await discoverModels(input);
      const count = result.models.length;
      const stored = input.name ? store.read().find((m) => m.name === input.name) : undefined;
      const provider = input.provider || stored?.provider || '';
      const apiUrl = input.apiUrl || stored?.apiUrl || '';
      const catalogLabel =
        provider === 'beeknoee' || isBeeknoeeUrl(apiUrl)
          ? 'Beeknoee'
          : provider === 'xingchi' || isXingchiUrl(apiUrl)
            ? 'Xingchi'
            : provider || 'provider';
      const matched =
        input.externalModelName && result.models.some((candidate) => candidate.id === input.externalModelName);
      return {
        success: true,
        status: result.status,
        message: matched
          ? `Connected and verified "${input.externalModelName}" in ${catalogLabel} catalog (${count} models).`
          : `Connected to ${catalogLabel} catalog (${count} models available).`,
      };
    },
    async testGeneration(input: ProbeParams) {
      const model = resolveProbe(input);
      if (!model.externalModelName) throw new Error('Enter a model ID before testing generation');
      const result = await dependencies.runGenerationProbe({
        ...model,
        name: model.name || `models/xingchi/${model.externalModelName}`,
        displayName: model.externalModelName,
        description: '',
      } as CustomModel);
      if (!result.success) throw Object.assign(new Error(result.error), { status: result.status });
      return result;
    },
  };
}
