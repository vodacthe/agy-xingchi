import { PROVIDERS } from './providers';
import { COMPACTION_TOKEN_RESERVE, NATIVE_DEFAULT_CHECKPOINT_THRESHOLD, detectModelCapabilities } from './proxy/modelUtils';

interface ValidationResult {
  valid: boolean;
  error?: string;
}

export function validateCustomModel(model: unknown): ValidationResult {
  if (!model || typeof model !== 'object') {
    return { valid: false, error: 'Model is null or not an object' };
  }
  const m = model as Record<string, unknown>;
  for (const field of ['name', 'provider', 'apiUrl']) {
    if (!m[field] || typeof m[field] !== 'string') {
      return { valid: false, error: `Missing or invalid required field: ${field}` };
    }
  }
  const name = m.name as string;
  if (!name.startsWith('models/') && !name.includes('/')) {
    return { valid: false, error: 'Model name must start with "models/"' };
  }
  const provider = m.provider as string;
  const validProviders = PROVIDERS.map((item) => item.id);
  if (!validProviders.includes(provider)) {
    return { valid: false, error: `Unsupported provider: ${provider}. Must be one of: ${validProviders.join(', ')}` };
  }
  const apiUrl = m.apiUrl as string;
  try {
    const url = new URL(apiUrl);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return { valid: false, error: 'API URL must use http or https protocol' };
    }
    if (url.username || url.password) {
      return { valid: false, error: 'Use the API key field instead of embedding credentials in the API URL' };
    }
  } catch (e) {
    return { valid: false, error: `Invalid API URL: ${(e as Error).message}` };
  }
  if (m.externalModelName && typeof m.externalModelName !== 'string') {
    return { valid: false, error: 'externalModelName must be a string' };
  }
  if (m.displayName && typeof m.displayName !== 'string') {
    return { valid: false, error: 'displayName must be a string' };
  }
  if (m.apiKey && typeof m.apiKey !== 'string') {
    return { valid: false, error: 'apiKey must be a string' };
  }
  if (m.allowUnauthorized !== undefined && typeof m.allowUnauthorized !== 'boolean') {
    return { valid: false, error: 'allowUnauthorized must be a boolean' };
  }
  if (m.apiFormat !== undefined && !['openai', 'responses', 'anthropic'].includes(m.apiFormat as string)) {
    return { valid: false, error: 'apiFormat must be openai, responses, or anthropic' };
  }
  for (const field of ['enabled', 'rawUrl', 'supportsVision', 'supportsThinking', 'encryptedHeaders']) {
    if (m[field] !== undefined && typeof m[field] !== 'boolean') {
      return { valid: false, error: `${field} must be a boolean` };
    }
  }
  for (const field of ['reasoningEffort', 'compactionReasoningEffort']) {
    const allowed =
      field === 'reasoningEffort'
        ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
        : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
    if (m[field] !== undefined && !allowed.includes(m[field] as string)) {
      return { valid: false, error: `Invalid ${field}` };
    }
  }
  for (const field of ['contextWindow', 'maxOutputTokens', 'thinkingBudget', 'timeout', 'idleTimeout', 'retryBudgetMs', 'maxRetries']) {
    const value = m[field];
    const minimum = field === 'thinkingBudget' || field === 'maxRetries' ? 0 : 1;
    const maximum =
      field === 'maxRetries' ? 5 : ['timeout', 'idleTimeout', 'retryBudgetMs'].includes(field) ? 3_600_000 : 1_000_000_000;
    if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum)) {
      return { valid: false, error: `${field} must be an integer from ${minimum} to ${maximum}` };
    }
  }
  if (m.contextWindow !== undefined && m.maxOutputTokens !== undefined && Number(m.maxOutputTokens) >= Number(m.contextWindow)) {
    return { valid: false, error: 'maxOutputTokens must be smaller than contextWindow' };
  }
  if (m.compactionThresholdPercent !== undefined) {
    if (!Number.isSafeInteger(m.compactionThresholdPercent) || Number(m.compactionThresholdPercent) < 10 || Number(m.compactionThresholdPercent) > 90) {
      return { valid: false, error: 'compactionThresholdPercent must be an integer from 10 to 90' };
    }
    if (m.contextWindow === undefined) {
      return { valid: false, error: 'Set the actual contextWindow before configuring compactionThresholdPercent' };
    }
    const cap = detectModelCapabilities(m as unknown as Parameters<typeof detectModelCapabilities>[0]);
    if (cap.maxTokens - cap.maxOutputTokens - COMPACTION_TOKEN_RESERVE < NATIVE_DEFAULT_CHECKPOINT_THRESHOLD) {
      return {
        valid: false,
        error: 'Requires at least 50000 input tokens after reserving output tokens and 1024 extra tokens',
      };
    }
  }
  if (m.fallbackModels !== undefined && (!Array.isArray(m.fallbackModels) || m.fallbackModels.length > 20 || m.fallbackModels.some((v) => typeof v !== 'string' || !v.trim()))) {
    return { valid: false, error: 'fallbackModels must contain up to 20 saved model names' };
  }
  if (m.nativeRoles !== undefined) {
    if (
      !Array.isArray(m.nativeRoles) ||
      m.nativeRoles.length > 2 ||
      m.nativeRoles.some((v) => v !== 'orchestrator' && v !== 'executor') ||
      new Set(m.nativeRoles).size !== m.nativeRoles.length
    ) {
      return { valid: false, error: 'nativeRoles must contain unique values from orchestrator and executor' };
    }
  }
  if (m.circuitBreaker !== undefined) {
    if (!m.circuitBreaker || typeof m.circuitBreaker !== 'object' || Array.isArray(m.circuitBreaker)) {
      return { valid: false, error: 'circuitBreaker must be an object' };
    }
    const options = m.circuitBreaker as Record<string, unknown>;
    if (options.enabled !== undefined && typeof options.enabled !== 'boolean') {
      return { valid: false, error: 'circuitBreaker.enabled must be boolean' };
    }
    for (const field of ['failureThreshold', 'cooldownMs']) {
      if (options[field] !== undefined && (!Number.isSafeInteger(options[field]) || Number(options[field]) < 1 || Number(options[field]) > 3_600_000)) {
        return { valid: false, error: `circuitBreaker.${field} must be a positive integer up to 3600000` };
      }
    }
  }
  if (m.customHeaders !== undefined) {
    if (!m.customHeaders || typeof m.customHeaders !== 'object' || Array.isArray(m.customHeaders)) {
      return { valid: false, error: 'customHeaders must be an object' };
    }
    for (const [key, value] of Object.entries(m.customHeaders)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /^(host|content-length|connection|transfer-encoding)$/i.test(key) || typeof value !== 'string' || /[\r\n]/.test(value)) {
        return { valid: false, error: 'customHeaders contains a reserved or invalid header' };
      }
    }
  }
  if (m.extraBody !== undefined) {
    if (!m.extraBody || typeof m.extraBody !== 'object' || Array.isArray(m.extraBody)) {
      return { valid: false, error: 'extraBody must be an object' };
    }
    const reserved = ['model', 'messages', 'input', 'instructions', 'contents', 'system', 'systemInstruction', 'tools', 'stream'];
    for (const key of Object.keys(m.extraBody)) {
      if (reserved.includes(key)) return { valid: false, error: `extraBody cannot override ${key}` };
    }
  }
  if (m.systemPrompt !== undefined && (typeof m.systemPrompt !== 'string' || m.systemPrompt.length > 20_000)) {
    return { valid: false, error: 'systemPrompt must be text of at most 20000 characters' };
  }
  return { valid: true };
}
