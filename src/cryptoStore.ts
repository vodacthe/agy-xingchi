// eslint-disable-next-line @typescript-eslint/no-var-requires
const { safeStorage, app } = (() => {
  try {
    return require('electron');
  } catch {
    return {};
  }
})();
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import * as os from 'node:os';
import log from './logger';

let credentialDirectory: string | undefined;

/** Set before reading credentials when running the Node proxy or CLI installer. */
export function configureCredentialDirectory(directory: string): void {
  credentialDirectory = path.resolve(directory);
}

function defaultDirectory(): string {
  return credentialDirectory || path.join(app?.getPath('home') || os.homedir(), '.gemini', 'antigravity');
}

function localKey(create: boolean): Buffer {
  const directory = defaultDirectory();
  const filename = path.join(directory, '.model-credentials-key');
  if (create && !fs.existsSync(filename)) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(filename, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const key = fs.readFileSync(filename);
  if (key.length !== 32) throw new Error('Invalid local credential encryption key');
  return key;
}

function encryptLocal(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', localKey(true), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return 'local-gcm:' + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function readable(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value !== 'none' && !/^(enc:|local-gcm:)/.test(value);
}

export function removePlaintextBackup(filePath: string): boolean {
  const backupPath = filePath + '.bak';
  try {
    if (!fs.lstatSync(backupPath).isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    const models: unknown = Array.isArray(parsed) ? parsed : parsed?.models;
    if (!Array.isArray(models)) return false;
    const exposed = models.some(
      (model) =>
        model &&
        typeof model === 'object' &&
        (readable(model.apiKey) || Object.values(model.customHeaders || {}).some(readable)),
    );
    if (!exposed) return false;
    fs.unlinkSync(backupPath);
    log.info('[CryptoStore] Removed unencrypted configuration backup.');
    return true;
  } catch {
    return false;
  }
}

export function isEncryptionAvailable(): boolean {
  try {
    return !!(safeStorage && safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

/**
 * Always encrypt with the shared user-local AES-256-GCM key so agy CLI,
 * Antigravity IDE, and Antigravity Desktop share one custom_models.json.
 */
export function encryptString(plainText: string): string {
  if (!plainText || plainText === 'none') return plainText;
  return encryptLocal(plainText);
}

export function decryptString(encryptedText: string): string {
  if (!encryptedText || encryptedText === 'none') return encryptedText;

  if (encryptedText.startsWith('local-gcm:')) {
    try {
      const bytes = Buffer.from(encryptedText.slice(10), 'base64');
      if (bytes.length < 28) throw new Error('Truncated ciphertext');
      const cipher = createDecipheriv('aes-256-gcm', localKey(false), bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
    } catch {
      log.error('[CryptoStore] Local credentials could not be decrypted. Re-enter the API key.');
      return 'DECRYPTION_FAILED';
    }
  }

  if (encryptedText.startsWith('enc:')) {
    const base64Data = encryptedText.substring(4);
    if (isEncryptionAvailable()) {
      try {
        return safeStorage.decryptString(Buffer.from(base64Data, 'base64'));
      } catch {
        log.error('[CryptoStore] OS-backed credentials could not be decrypted.');
        return 'DECRYPTION_FAILED';
      }
    }
    return 'DECRYPTION_FAILED_STORAGE_UNAVAILABLE';
  }

  if (encryptedText.startsWith('fallback:')) {
    try {
      return Buffer.from(encryptedText.substring(9), 'base64').toString('utf-8');
    } catch {
      return 'DECRYPTION_FAILED';
    }
  }

  return encryptedText;
}

export function protectStoredSecret(value: string): string {
  if (!readable(value)) return value;
  if (!value.startsWith('fallback:')) return encryptString(value);
  const plain = decryptString(value);
  return plain === 'DECRYPTION_FAILED' ? value : encryptString(plain);
}

interface ModelWithKey {
  apiKey?: string;
  encrypted?: boolean;
  provider?: string;
  [key: string]: unknown;
}

export function encryptModels(models: ModelWithKey[] | null): ModelWithKey[] {
  if (!models || !Array.isArray(models)) return [];
  return models.map((model) => {
    if (model.apiKey && model.apiKey !== 'none' && !model.encrypted) {
      return {
        ...model,
        apiKey: encryptString(model.apiKey),
        encrypted: true,
      };
    }
    return model;
  });
}

export function decryptModels(models: ModelWithKey[] | null): ModelWithKey[] {
  if (!models || !Array.isArray(models)) return [];
  return models.map((model) => {
    if (model.encrypted) {
      return {
        ...model,
        apiKey: decryptString(model.apiKey as string),
        encrypted: false,
      };
    }
    return model;
  });
}
