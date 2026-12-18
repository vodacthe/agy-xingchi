import type { ApiFormat } from './providers';
import type { ModelEntry } from './modelStore';
import type { JsonRequester } from './xingchi';

export const BEEKNOEE_ORIGIN = 'https://platform.beeknoee.com';
export const BEEKNOEE_API_URL = 'https://platform.beeknoee.com/v1';
export const BEEKNOEE_MODELS_URL = 'https://platform.beeknoee.com/v1/models';
export const BEEKNOEE_CATALOG_URLS = [
  'https://platform.beeknoee.com/text-embedding-models',
  'https://platform.beeknoee.com/image-video-models',
  'https://platform.beeknoee.com/audio-models',
] as const;

const VND_PER_USD = 26_000;
const REFERENCE_TOKEN_VND_FACTOR = (10_000 / 1_000_000) * VND_PER_USD;

export type TextRequester = (urlValue: string) => Promise<{ status: number; text: string }>;

export interface BeeknoeePricingInfo {
  isFree: boolean;
  sortPrice: number;
  priceLabel: string;
  inputPrice?: number;
  outputPrice?: number;
  fixedPriceVND?: number;
  discountPercent?: number;
}

export interface DiscoveredBeeknoeeModel {
  id: string;
  displayName: string;
  apiFormat: ApiFormat;
  supportsVision: boolean;
  supportsThinking: boolean;
  contextWindow?: number;
  reasoningEffort?: 'high';
  isFree?: boolean;
  sortPrice?: number;
  priceLabel?: string;
}

export function isBeeknoeeUrl(apiUrl: string): boolean {
  try {
    const url = new URL(apiUrl);
    return url.origin === BEEKNOEE_ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function inferBeeknoeeApiFormat(_modelId: string): ApiFormat {
  return 'openai';
}

export function formatBeeknoeeDisplayName(modelId: string): string {
  return `Beeknoee · ${modelId.replace(/^models\//, '')}`;
}

export function beeknoeeSlug(modelId: string): string {
  const cleaned = modelId
    .replace(/^models\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return `models/beeknoee/${cleaned || 'model'}`;
}

function formatUsdCompact(value: number): string {
  if (value <= 0) return '0';
  if (value >= 1) return Number(value.toFixed(2)).toString();
  if (value >= 0.01) return Number(value.toFixed(3)).toString();
  return Number(value.toFixed(4)).toString();
}

function computePricingInfo(id: string, entry: Record<string, unknown>): BeeknoeePricingInfo {
  const rawDisc = Number(entry.discountPercent ?? entry.discountFree ?? 0);
  const disc = Number.isFinite(rawDisc) ? Math.max(0, Math.min(100, rawDisc)) : 0;
  const factor = (100 - disc) / 100;

  const rawIn = Number(entry.inputPrice);
  const inputPrice = Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : 0;
  const hasOut = entry.outputPrice !== null && entry.outputPrice !== undefined && Number.isFinite(Number(entry.outputPrice));
  const outputPrice = hasOut ? Math.max(0, Number(entry.outputPrice)) : undefined;

  const effIn = inputPrice * factor;
  const effOut = outputPrice !== undefined ? outputPrice * factor : undefined;

  const tiers = Array.isArray(entry.pricingTiers)
    ? (entry.pricingTiers as Record<string, unknown>[])
        .map((tier) => Number(tier?.priceVND))
        .filter((price) => Number.isFinite(price) && price >= 0)
    : [];
  const rawFixed = Number(entry.fixedPriceVND);
  const fixedPriceVND = Number.isFinite(rawFixed) && rawFixed > 0 ? rawFixed : undefined;
  const pricingMode = typeof entry.pricingMode === 'string' ? entry.pricingMode : '';

  let effectivePriceVnd = 0;
  if (disc >= 100) {
    effectivePriceVnd = 0;
  } else if (tiers.length > 0) {
    effectivePriceVnd = Math.min(...tiers) * factor;
  } else if (fixedPriceVND !== undefined) {
    effectivePriceVnd = fixedPriceVND * factor;
  } else if (pricingMode === 'SEARCH_UNIT') {
    effectivePriceVnd = (inputPrice / 1000) * VND_PER_USD * factor;
  } else {
    effectivePriceVnd = (inputPrice + (outputPrice ?? 0)) * REFERENCE_TOKEN_VND_FACTOR * factor;
  }

  const hasPerRequestCharge = tiers.length > 0 || fixedPriceVND !== undefined;
  const isFree =
    disc >= 100 ||
    id.toLowerCase().endsWith(':free') ||
    (!hasPerRequestCharge && effectivePriceVnd === 0);

  let priceLabel: string;
  if (isFree && effectivePriceVnd === 0) {
    priceLabel = 'FREE';
  } else if (isFree && effectivePriceVnd > 0) {
    priceLabel = `FREE (${Math.round(effectivePriceVnd)}đ/req)`;
  } else if (hasPerRequestCharge) {
    priceLabel = `${Math.round(effectivePriceVnd)}đ/req`;
  } else if (effOut !== undefined) {
    priceLabel = `$${formatUsdCompact(effIn)}/$${formatUsdCompact(effOut)}`;
  } else {
    priceLabel = `$${formatUsdCompact(effIn)}/1M`;
  }

  return {
    isFree,
    sortPrice: Number(effectivePriceVnd.toFixed(6)),
    priceLabel,
    ...(Number.isFinite(rawIn) ? { inputPrice } : {}),
    ...(outputPrice !== undefined ? { outputPrice } : {}),
    ...(fixedPriceVND !== undefined ? { fixedPriceVND } : {}),
    ...(disc > 0 ? { discountPercent: disc } : {}),
  };
}

function collectCatalogEntries(value: unknown, result: Map<string, BeeknoeePricingInfo>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectCatalogEntries(item, result);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.providerModelId === 'string' && obj.providerModelId.trim()) {
    const id = obj.providerModelId.replace(/^models\//, '').trim();
    if (!result.has(id)) {
      result.set(id, computePricingInfo(id, obj));
    }
  }
  for (const child of Object.values(obj)) {
    if (child && typeof child === 'object') collectCatalogEntries(child, result);
  }
}

export function parseBeeknoeeCatalogHtml(html: string): Map<string, BeeknoeePricingInfo> {
  const result = new Map<string, BeeknoeePricingInfo>();
  if (!html) return result;
  const chunks: string[] = [];
  const pushRe = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let match: RegExpExecArray | null;
  while ((match = pushRe.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {
      // Ignore malformed chunk strings.
    }
  }
  const rsc = chunks.length > 0 ? chunks.join('') : html;
  for (const line of rsc.split('\n')) {
    if (!line.includes('"providerModelId"')) continue;
    const objIdx = line.indexOf('{');
    const arrIdx = line.indexOf('[');
    const start =
      objIdx >= 0 && arrIdx >= 0 ? Math.min(objIdx, arrIdx) : Math.max(objIdx, arrIdx);
    if (start < 0) continue;
    try {
      collectCatalogEntries(JSON.parse(line.slice(start)), result);
    } catch {
      // Ignore unparseable RSC fragments.
    }
  }
  return result;
}

export async function fetchBeeknoeePricing(requestText: TextRequester): Promise<Map<string, BeeknoeePricingInfo>> {
  const merged = new Map<string, BeeknoeePricingInfo>();
  const settled = await Promise.allSettled(BEEKNOEE_CATALOG_URLS.map((url) => requestText(url)));
  for (const outcome of settled) {
    if (outcome.status !== 'fulfilled') continue;
    if (outcome.value.status !== 200 || !outcome.value.text) continue;
    for (const [id, info] of parseBeeknoeeCatalogHtml(outcome.value.text)) {
      if (!merged.has(id)) merged.set(id, info);
    }
  }
  return merged;
}

export interface SortableBeeknoeeModel {
  id?: string;
  externalModelName?: string;
  name?: string;
  isFree?: boolean;
  sortPrice?: number;
}

export function sortBeeknoeeModels<T extends SortableBeeknoeeModel>(models: readonly T[]): T[] {
  const labelOf = (item: T) => (item.id || item.externalModelName || item.name || '').trim();
  const isFreeOf = (item: T) => item.isFree ?? labelOf(item).toLowerCase().endsWith(':free');
  const priceOf = (item: T) =>
    typeof item.sortPrice === 'number' && Number.isFinite(item.sortPrice) ? item.sortPrice : Number.POSITIVE_INFINITY;

  return [...models].sort((a, b) => {
    const freeA = isFreeOf(a);
    const freeB = isFreeOf(b);
    if (freeA !== freeB) return freeA ? -1 : 1;
    const priceA = priceOf(a);
    const priceB = priceOf(b);
    if (priceA !== priceB) return priceA - priceB;
    return labelOf(a).localeCompare(labelOf(b));
  });
}

export function parseBeeknoeeModelsResponse(
  data: unknown,
  pricingMap?: ReadonlyMap<string, BeeknoeePricingInfo>,
): DiscoveredBeeknoeeModel[] {
  const root = data as { data?: unknown[]; models?: unknown[] } | unknown[] | null;
  const rawList = Array.isArray(root)
    ? root
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : [];
  const seen = new Set<string>();
  const models: DiscoveredBeeknoeeModel[] = [];
  for (const item of rawList) {
    const entry = typeof item === 'string' ? { id: item } : (item as Record<string, unknown> | null);
    const rawId = typeof entry?.id === 'string' ? entry.id : typeof entry?.name === 'string' ? entry.name : '';
    const id = rawId.replace(/^models\//, '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const apiFormat = inferBeeknoeeApiFormat(id);
    const supportsVision = typeof entry?.supports_vision === 'boolean' ? entry.supports_vision : false;
    const supportsThinking =
      typeof entry?.supports_thinking === 'boolean'
        ? entry.supports_thinking
        : /(?:thinking|reason|deepseek-v4|r1|claude|gemini)/i.test(id);
    const contextWindow =
      typeof entry?.context_window === 'number' &&
      Number.isSafeInteger(entry.context_window) &&
      entry.context_window > 0
        ? entry.context_window
        : undefined;
    const pricing = pricingMap?.get(id);
    const isFree = pricing ? pricing.isFree : id.toLowerCase().endsWith(':free');
    const sortPrice = pricing ? pricing.sortPrice : undefined;
    const priceLabel = pricing ? pricing.priceLabel : isFree ? 'FREE' : undefined;
    models.push({
      id,
      displayName: formatBeeknoeeDisplayName(id),
      apiFormat,
      supportsVision,
      supportsThinking,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(supportsThinking ? { reasoningEffort: 'high' as const } : {}),
      isFree,
      ...(sortPrice !== undefined ? { sortPrice } : {}),
      ...(priceLabel !== undefined ? { priceLabel } : {}),
    });
  }
  return sortBeeknoeeModels(models);
}

export async function fetchBeeknoeeModels(
  apiKey: string,
  requestJson: JsonRequester,
  requestText?: TextRequester,
): Promise<DiscoveredBeeknoeeModel[]> {
  if (!apiKey || !apiKey.trim()) throw new Error('Beeknoee API key is required.');
  const modelsPromise = (async () => {
    let response: { status: number; data: unknown };
    try {
      response = await requestJson(BEEKNOEE_MODELS_URL, {
        Authorization: `Bearer ${apiKey.trim()}`,
      });
    } catch (error) {
      const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
      throw new Error(`Could not connect to Beeknoee to fetch models${detail}.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Beeknoee rejected the API key (HTTP ${response.status}).`);
    }
    if (response.status !== 200) {
      throw new Error(`Beeknoee model list failed (HTTP ${response.status}).`);
    }
    return response.data;
  })();

  const pricingPromise = requestText ? fetchBeeknoeePricing(requestText) : Promise.resolve(undefined);
  const [data, pricingMap] = await Promise.all([modelsPromise, pricingPromise]);
  return parseBeeknoeeModelsResponse(data, pricingMap);
}

export function buildBeeknoeeModel(
  apiKey: string,
  item: DiscoveredBeeknoeeModel,
  displayNameOverride?: string,
): ModelEntry {
  const isFree = item.isFree ?? item.id.toLowerCase().endsWith(':free');
  const priceLabel = item.priceLabel ?? (isFree ? 'FREE' : undefined);
  return {
    name: beeknoeeSlug(item.id),
    displayName: displayNameOverride?.trim() || item.displayName,
    description: priceLabel ? `Beeknoee (${item.apiFormat} · ${priceLabel})` : `Beeknoee (${item.apiFormat})`,
    provider: 'beeknoee',
    apiFormat: item.apiFormat,
    apiUrl: BEEKNOEE_API_URL,
    apiKey: apiKey.trim(),
    externalModelName: item.id,
    rawUrl: false,
    enabled: true,
    supportsVision: item.supportsVision,
    supportsThinking: item.supportsThinking,
    ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
    ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
    isFree,
    ...(typeof item.sortPrice === 'number' && Number.isFinite(item.sortPrice) ? { sortPrice: item.sortPrice } : {}),
    ...(priceLabel ? { priceLabel } : {}),
  };
}

export function buildBeeknoeeModels(apiKey: string, discovered: DiscoveredBeeknoeeModel[]): ModelEntry[] {
  return sortBeeknoeeModels(discovered).map((item) => buildBeeknoeeModel(apiKey, item));
}
