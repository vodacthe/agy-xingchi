import type { ApiFormat } from './providers';
import type { ModelEntry } from './modelStore';

export const XINGCHI_ORIGIN = 'https://api.xingchiapi.com';
export const XINGCHI_API_URL = 'https://api.xingchiapi.com/v1';
export const XINGCHI_MODELS_URL = 'https://api.xingchiapi.com/v1/models';
export const XINGCHI_USAGE_URL = 'https://api.xingchiapi.com/v1/usage';

function resolveClientVersion(): string {
  try {
    const pkg = require('../package.json') as { name?: string; version?: string };
    if (pkg?.name === 'agy-xingchi' && typeof pkg.version === 'string' && pkg.version) return pkg.version;
  } catch {
    // Inside Antigravity Desktop app.asar, package.json belongs to Antigravity.
  }
  return '1.0.9';
}

export const XINGCHI_USER_AGENT = `agy-xingchi/${resolveClientVersion()}`;

export interface DiscoveredXingchiModel {
  id: string;
  displayName: string;
  apiFormat: ApiFormat;
  supportsVision: boolean;
  supportsThinking: boolean;
  reasoningEffort?: 'high';
}

export interface XingchiQuota {
  remaining: number;
  limit?: number;
  used?: number;
  unit: 'USD';
  source: 'budget' | 'balance';
}

export type JsonRequester = (
  urlValue: string,
  headers?: Record<string, string>,
  allowUnauthorized?: boolean,
) => Promise<{ status: number; data: unknown }>;

export function isXingchiUrl(apiUrl: string): boolean {
  try {
    const url = new URL(apiUrl);
    return url.origin === XINGCHI_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function inferXingchiApiFormat(modelId: string): ApiFormat {
  const id = modelId.trim().toLowerCase();
  if (/^claude\b/.test(id)) return 'anthropic';
  // Xingchi disabled /v1/chat/completions; non-Claude models route through /v1/responses.
  return 'responses';
}

export function formatXingchiDisplayName(modelId: string): string {
  return `Xingchi · ${modelId.replace(/^models\//, '')}`;
}

export function xingchiSlug(modelId: string): string {
  const cleaned = modelId
    .replace(/^models\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return `models/xingchi/${cleaned || 'model'}`;
}

export function parseXingchiModelsResponse(data: unknown): DiscoveredXingchiModel[] {
  const root = data as { data?: unknown[]; models?: unknown[] } | unknown[] | null;
  const rawList = Array.isArray(root)
    ? root
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : [];
  const seen = new Set<string>();
  const models: DiscoveredXingchiModel[] = [];
  for (const item of rawList) {
    const entry = typeof item === 'string' ? { id: item } : (item as Record<string, unknown> | null);
    const rawId = typeof entry?.id === 'string' ? entry.id : typeof entry?.name === 'string' ? entry.name : '';
    const id = rawId.replace(/^models\//, '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const apiFormat = inferXingchiApiFormat(id);
    const supportsThinking =
      apiFormat === 'responses' || /(?:thinking|reason|claude-3-7|claude-sonnet-4|claude-opus-4|deepseek-r1)/i.test(id);
    models.push({
      id,
      displayName: formatXingchiDisplayName(id),
      apiFormat,
      supportsVision: true,
      supportsThinking,
      ...(supportsThinking && apiFormat === 'responses' ? { reasoningEffort: 'high' as const } : {}),
    });
  }
  return models;
}

export function parseXingchiQuotaResponse(data: unknown): XingchiQuota {
  const record = data as Record<string, unknown> | null;
  const budget =
    record?.quota && typeof record.quota === 'object' && !Array.isArray(record.quota)
      ? (record.quota as Record<string, unknown>)
      : undefined;
  const amounts = budget ?? record;
  const validAmount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!amounts || (amounts.unit !== undefined && amounts.unit !== 'USD')) {
    throw new Error('Xingchi did not return a valid USD budget.');
  }
  for (const field of ['remaining', 'limit', 'used', 'balance']) {
    if (amounts[field] !== undefined && !validAmount(amounts[field])) {
      throw new Error('Xingchi returned invalid budget amounts.');
    }
  }
  const limit = budget?.limit;
  const used = budget?.used;
  const remaining =
    amounts.remaining ??
    (!budget ? amounts.balance : undefined) ??
    (validAmount(limit) && validAmount(used) ? Math.max(0, limit - used) : undefined);
  if (!validAmount(remaining)) throw new Error('Xingchi did not return a remaining budget.');
  return {
    remaining,
    ...(validAmount(limit) ? { limit } : {}),
    ...(validAmount(used) ? { used } : {}),
    unit: 'USD',
    source: budget ? 'budget' : 'balance',
  };
}

export async function fetchXingchiModels(apiKey: string, requestJson: JsonRequester): Promise<DiscoveredXingchiModel[]> {
  if (!apiKey || !apiKey.trim()) throw new Error('Xingchi API key is required.');
  let response: { status: number; data: unknown };
  try {
    response = await requestJson(XINGCHI_MODELS_URL, {
      Authorization: `Bearer ${apiKey.trim()}`,
      'User-Agent': XINGCHI_USER_AGENT,
    });
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
    throw new Error(`Could not connect to XingchiAPI to fetch models${detail}.`);
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(`XingchiAPI rejected the API key (HTTP ${response.status}).`);
  }
  if (response.status !== 200) {
    throw new Error(`XingchiAPI model list failed (HTTP ${response.status}).`);
  }
  return parseXingchiModelsResponse(response.data);
}

export async function fetchXingchiQuota(apiKey: string, requestJson: JsonRequester): Promise<XingchiQuota> {
  if (!apiKey || !apiKey.trim()) throw new Error('Xingchi API key is required.');
  let response: { status: number; data: unknown };
  try {
    response = await requestJson(XINGCHI_USAGE_URL, {
      Authorization: `Bearer ${apiKey.trim()}`,
      'User-Agent': XINGCHI_USER_AGENT,
    });
  } catch (error) {
    const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
    throw new Error(`Could not retrieve Xingchi budget${detail}. Check connectivity and retry.`);
  }
  if (response.status !== 200) {
    throw new Error(`Xingchi budget request failed (HTTP ${response.status}).`);
  }
  return parseXingchiQuotaResponse(response.data);
}

export function buildXingchiModel(
  apiKey: string,
  item: DiscoveredXingchiModel,
  displayNameOverride?: string,
): ModelEntry {
  return {
    name: xingchiSlug(item.id),
    displayName: displayNameOverride?.trim() || item.displayName,
    description: `XingchiAPI (${item.apiFormat})`,
    provider: 'xingchi',
    apiFormat: item.apiFormat,
    apiUrl: XINGCHI_API_URL,
    apiKey: apiKey.trim(),
    externalModelName: item.id,
    rawUrl: false,
    enabled: true,
    supportsVision: item.supportsVision,
    supportsThinking: item.supportsThinking,
    ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
  };
}

export function buildXingchiModels(apiKey: string, discovered: DiscoveredXingchiModel[]): ModelEntry[] {
  return discovered.map((item) => buildXingchiModel(apiKey, item));
}
