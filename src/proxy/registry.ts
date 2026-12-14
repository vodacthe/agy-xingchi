/** Wire-format dispatch for OpenAI, OpenAI Responses, and Anthropic Messages. */
import * as openai from './translators/openai';
import * as responses from './translators/responses';
import * as anthropic from './translators/anthropic';
import { ApiFormat, resolveApiFormat } from '../providers';
import { XINGCHI_USER_AGENT } from '../xingchi';
import type { ToolSchemas } from './translators/utils';
import { normalizeArtifactCandidate, normalizeArtifactResponse, type ArtifactContext } from './artifactMetadata';

export interface TranslatorModule {
  [key: string]: unknown;
}
export interface ProviderHeaders {
  'Content-Type': string;
  [key: string]: string | undefined;
}

export function getTranslator(provider: string, apiFormat?: ApiFormat): TranslatorModule {
  const format = resolveApiFormat(provider, apiFormat);
  return format === 'anthropic' ? anthropic : format === 'responses' ? responses : openai;
}

export function translateRequest(
  provider: string,
  body: unknown,
  modelName: string,
  apiFormat?: ApiFormat,
  stateKey?: string,
): unknown {
  const format = resolveApiFormat(provider, apiFormat);
  if (format === 'anthropic') return anthropic.mapGeminiToAnthropic(body as never, modelName, stateKey);
  if (format === 'responses') return responses.mapGeminiToResponses(body as never, modelName, stateKey);
  return openai.mapGeminiToOpenAI(body as never, modelName, stateKey);
}

export function translateResponse(
  provider: string,
  response: unknown,
  stateKey: string,
  apiFormat?: ApiFormat,
  toolSchemas?: ToolSchemas,
  artifactContext?: ArtifactContext,
): unknown {
  const format = resolveApiFormat(provider, apiFormat);
  const mapped =
    format === 'anthropic'
      ? anthropic.mapAnthropicToGemini(response as never, stateKey, toolSchemas)
      : format === 'responses'
        ? responses.mapResponsesToGemini(response, stateKey, toolSchemas)
        : openai.mapOpenAIToGemini(response as never, stateKey, toolSchemas);
  return normalizeArtifactResponse(mapped, artifactContext);
}

export function translateStreamChunk(
  provider: string,
  chunk: unknown,
  stateKey: string,
  apiFormat?: ApiFormat,
  streamKey?: string,
  toolSchemas?: ToolSchemas,
  artifactContext?: ArtifactContext,
): unknown {
  const format = resolveApiFormat(provider, apiFormat);
  const mapped =
    format === 'anthropic'
      ? anthropic.mapAnthropicChunkToGemini(chunk as never, stateKey, streamKey, toolSchemas)
      : format === 'responses'
        ? responses.mapResponsesChunkToGemini(chunk, stateKey, streamKey, toolSchemas)
        : openai.mapOpenAIChunkToGemini(chunk as never, stateKey, streamKey, toolSchemas);
  return normalizeArtifactCandidate(mapped, artifactContext);
}

export function getProviderHeaders(provider: string, apiKey = '', apiFormat?: ApiFormat): ProviderHeaders {
  const headers: ProviderHeaders = { 'Content-Type': 'application/json' };
  if (provider === 'xingchi') headers['User-Agent'] = XINGCHI_USER_AGENT;
  const format = resolveApiFormat(provider, apiFormat);
  if (format === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  if (apiKey && apiKey !== 'none') {
    if (/^(enc:|fallback:|local-gcm:|DECRYPTION_FAILED)/.test(apiKey)) {
      throw new Error('API key could not be decrypted; save the key again.');
    }
    if (format === 'anthropic') headers['x-api-key'] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function supportsStreaming(_provider: string): boolean {
  return true;
}

export function getProviderUrl(
  baseUrl: string,
  _modelName: string,
  _isStream: boolean,
  translator: TranslatorModule | null,
): string {
  const url = new URL(baseUrl);
  let pathname = url.pathname.replace(/\/+$/, '');
  const anthropicFormat = translator === anthropic;
  const responsesFormat = translator === responses;
  pathname = pathname.replace(/\/(?:chat\/completions|completions|responses|messages)$/, '');
  if (!pathname) pathname = '/v1';
  pathname += anthropicFormat ? '/messages' : responsesFormat ? '/responses' : '/chat/completions';
  url.pathname = pathname;
  return url.toString();
}
