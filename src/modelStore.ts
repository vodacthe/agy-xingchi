/** Encrypted model storage shared by agy-xingchi CLI, IDE proxy, and Desktop addon. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateCustomModel } from './schemaValidator';

export interface ModelEntry {
  name: string;
  provider: string;
  apiUrl: string;
  apiKey?: string;
  externalModelName: string;
  displayName?: string;
  description?: string;
  enabled?: boolean;
  nativeRoles?: ('orchestrator' | 'executor')[];
  encrypted?: boolean;
  [key: string]: unknown;
}

export interface SecretCodec {
  encryptString(value: string): string;
  decryptString(value: string): string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}

export function normalizeModelConfig(payload: unknown): ModelEntry[] {
  let value = payload;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length > 4 * 1024 * 1024) throw new Error('Model import exceeds 4 MB');
    try {
      value = JSON.parse(text);
    } catch {
      value = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
    }
  }
  let entries: unknown[];
  if (Array.isArray(value)) entries = value;
  else {
    const root = object(value);
    if (Array.isArray(root.models)) entries = root.models;
    else throw new Error('Configuration must contain a models array');
  }
  if (entries.length > 5000) throw new Error('Too many models (maximum 5000)');
  return entries.map((entry) => {
    const model = { ...object(entry) };
    if (model.extraHeaders && !model.customHeaders) model.customHeaders = model.extraHeaders;
    if (model.useRawBaseUrl !== undefined && model.rawUrl === undefined) model.rawUrl = model.useRawBaseUrl;
    if (model.supportsImages !== undefined && model.supportsVision === undefined) {
      model.supportsVision = model.supportsImages;
    }
    delete model.extraHeaders;
    delete model.useRawBaseUrl;
    delete model.supportsImages;
    model.externalModelName ||= typeof model.name === 'string' ? model.name.replace(/^models\//, '') : '';
    return model as unknown as ModelEntry;
  });
}

export function readModelConfig(filename: string): ModelEntry[] {
  try {
    return normalizeModelConfig(JSON.parse(fs.readFileSync(filename, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function writeJsonAtomic(filename: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filename);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function isMaskedSecret(value: unknown): boolean {
  return typeof value === 'string' && (value === '********' || value.startsWith('***') || value.includes('...'));
}

export function decodeSecret(value: string | undefined, codec: SecretCodec): string {
  if (!value || value === 'none') return '';
  const decoded = codec.decryptString(value);
  if (!decoded || decoded.startsWith('DECRYPTION_FAILED')) {
    throw new Error('Saved key cannot be decrypted on this machine. Enter it again.');
  }
  return decoded;
}

export function redactModel(model: ModelEntry): ModelEntry {
  const result = { ...model };
  result.apiKey = model.apiKey && model.apiKey !== 'none' ? '********' : '';
  if (model.customHeaders && typeof model.customHeaders === 'object') {
    result.customHeaders = Object.fromEntries(Object.keys(model.customHeaders).map((key) => [key, '********']));
  }
  return result;
}

export class ModelStore {
  constructor(
    readonly filename: string,
    readonly codec: SecretCodec,
  ) {}

  read(): ModelEntry[] {
    return readModelConfig(this.filename);
  }

  list(): ModelEntry[] {
    return this.read().map(redactModel);
  }

  private prepare(input: ModelEntry, existing?: ModelEntry): ModelEntry {
    const model = { ...input };
    delete model.originalName;
    delete model.copyFrom;
    delete model.nativeCatalogId;
    delete model.nativeModelId;
    delete model.nativePickerAvailable;
    delete model.nativePickerError;
    delete model.nativeContextWindow;
    delete model.nativeMaxOutputTokens;
    delete model.nativeModelExperiments;
    if (!model.name?.startsWith('models/')) model.name = `models/${model.name || ''}`;
    if (model.name === 'models/') throw new Error('Model name is required');
    const valid = validateCustomModel(model);
    if (!valid.valid) throw new Error(valid.error);
    if (Array.isArray(model.nativeRoles) && model.nativeRoles.length === 0) delete model.nativeRoles;

    if (
      existing &&
      (model.provider !== existing.provider || new URL(model.apiUrl).origin !== new URL(existing.apiUrl).origin)
    ) {
      if (
        (existing.apiKey && existing.apiKey !== 'none' && (!model.apiKey || isMaskedSecret(model.apiKey))) ||
        Object.values(model.customHeaders || {}).some(isMaskedSecret)
      ) {
        throw new Error('Enter fresh credentials when changing the provider or server address');
      }
    }

    if (isMaskedSecret(model.apiKey) || model.apiKey === undefined) {
      if (isMaskedSecret(model.apiKey) && !existing?.apiKey) throw new Error('Enter a key for this new model');
      model.apiKey = existing?.apiKey || '';
      model.encrypted = existing?.encrypted || false;
      if (model.apiKey && !model.encrypted) {
        model.apiKey = this.codec.encryptString(decodeSecret(model.apiKey, this.codec));
        model.encrypted = true;
      }
    } else {
      if (/^(enc:|local-gcm:)/.test(model.apiKey || '')) {
        throw new Error('Machine-encrypted keys cannot be imported. Enter a fresh key.');
      }
      const plain = decodeSecret(model.apiKey, this.codec);
      model.apiKey = plain ? this.codec.encryptString(plain) : '';
      model.encrypted = !!plain;
    }

    if (model.customHeaders && typeof model.customHeaders === 'object') {
      const old = (existing?.customHeaders || {}) as Record<string, string>;
      model.customHeaders = Object.fromEntries(
        Object.entries(model.customHeaders).map(([key, value]) => {
          if (isMaskedSecret(value)) {
            if (!old[key]) throw new Error(`Enter a value for header ${key}`);
            return [key, existing?.encryptedHeaders ? old[key] : this.codec.encryptString(old[key])];
          }
          return [key, this.codec.encryptString(String(value))];
        }),
      );
      model.encryptedHeaders = true;
    }
    return model;
  }

  save(input: ModelEntry & { originalName?: string; copyFrom?: string }): void {
    const models = this.read();
    const target = input.name?.startsWith('models/') ? input.name : `models/${input.name}`;
    const sourceName = input.originalName || input.copyFrom || target;
    const existing = models.find((model) => model.name === sourceName);
    if ((input.originalName || input.copyFrom) && !existing) throw new Error('Original model no longer exists');
    if ((input.originalName || input.copyFrom) && sourceName !== target && models.some((m) => m.name === target)) {
      throw new Error('A model with that name already exists');
    }
    const prepared = this.prepare({ ...input, name: target }, existing);
    const replaceName = input.copyFrom ? target : sourceName;
    const index = models.findIndex((model) => model.name === replaceName);
    if (index < 0) models.push(prepared);
    else models[index] = prepared;
    writeJsonAtomic(this.filename, { models });
  }

  replaceAll(incoming: ModelEntry[]): void {
    const existing = this.read();
    const byName = new Map(existing.map((item) => [item.name, item]));
    const prepared = incoming.map((item) => {
      const name = item.name?.startsWith('models/') ? item.name : `models/${item.name || ''}`;
      return this.prepare({ ...item, name }, byName.get(name));
    });
    writeJsonAtomic(this.filename, { models: prepared });
  }

  replaceMatching(predicate: (entry: ModelEntry) => boolean, incoming: ModelEntry[]): void {
    const existing = this.read();
    const kept = existing.filter((entry) => !predicate(entry));
    const byName = new Map(existing.map((item) => [item.name, item]));
    const prepared = incoming.map((item) => {
      const name = item.name?.startsWith('models/') ? item.name : `models/${item.name || ''}`;
      return this.prepare({ ...item, name }, byName.get(name));
    });
    writeJsonAtomic(this.filename, { models: [...kept, ...prepared] });
  }

  delete(name: string): void {
    const models = this.read().filter((model) => model.name !== name);
    for (const model of models) {
      if (Array.isArray(model.fallbackModels)) {
        model.fallbackModels = model.fallbackModels.filter((item) => item !== name);
      }
    }
    writeJsonAtomic(this.filename, { models });
  }

  export(): { version: number; models: ModelEntry[] } {
    return {
      version: 1,
      models: this.read().map((entry) => {
        const model = { ...entry };
        delete model.apiKey;
        delete model.encrypted;
        delete model.customHeaders;
        delete model.extraHeaders;
        delete model.encryptedHeaders;
        return model;
      }),
    };
  }
}
