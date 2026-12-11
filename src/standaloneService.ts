/** Owned loopback proxy service for agy CLI and Antigravity IDE. */
import type * as http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import * as codec from './cryptoStore';
import { createModelManager } from './modelManagement';
import { createModelActions } from './modelActions';
import { startProxy, stopProxy } from './proxy';

export interface ServiceOptions {
  port: number;
  dataDirectory: string;
  token: string;
  instance: string;
  onStop?: () => void;
}

function equalSecret(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const bytes = Buffer.from(actual);
  const wanted = Buffer.from(expected);
  return bytes.length === wanted.length && timingSafeEqual(bytes, wanted);
}

function equalToken(actual: unknown, expected: string): boolean {
  return equalSecret(actual, `Bearer ${expected}`);
}

async function readSmallJson(req: http.IncomingMessage, limit: number): Promise<unknown> {
  let length = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req) {
      length += chunk.length;
      if (length > limit) return undefined;
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

export async function startStandaloneService(
  options: ServiceOptions,
): Promise<{ port: number; stop: () => Promise<void> }> {
  if (!/^[a-f0-9]{64}$/.test(options.token) || !/^[a-f0-9-]{36}$/.test(options.instance)) {
    throw new Error('Invalid service identity');
  }
  codec.configureCredentialDirectory(options.dataDirectory);
  const manager = createModelManager(options.dataDirectory, codec);
  const actions = createModelActions(manager);
  const stop = async () => {
    await stopProxy();
  };

  const respond = (res: http.ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };

  const handleManagement = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (!(req.url || '').startsWith('/_addon')) return false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!equalToken(req.headers.authorization, options.token)) {
      respond(res, 401, { error: 'Unauthorized management request' });
      return true;
    }
    if (req.method === 'GET' && req.url === '/_addon/health') {
      respond(res, 200, {
        service: 'agy-xingchi-proxy',
        instance: options.instance,
        pid: process.pid,
        port: options.port,
      });
      return true;
    }
    if (req.method === 'POST' && req.url === '/_addon/stop') {
      respond(res, 200, { success: true });
      setImmediate(() => {
        void stop().then(() => options.onStop?.());
      });
      return true;
    }
    if (req.method !== 'POST' || req.url !== '/_addon/rpc') {
      respond(res, 404, { error: 'Unknown management route' });
      return true;
    }
    void readSmallJson(req, 1024 * 1024).then(async (payload) => {
      const call = payload as { channel?: unknown; args?: unknown[] } | undefined;
      const action = typeof call?.channel === 'string' ? actions[call.channel] : undefined;
      if (!action) {
        respond(res, 400, { success: false, error: 'Unsupported management action' });
        return;
      }
      try {
        const args = Array.isArray(call?.args) ? call.args : [];
        const result = await action(...args);
        respond(res, 200, result);
      } catch (error) {
        const status = (error as { status?: number }).status || 400;
        respond(res, status, { success: false, error: (error as Error).message });
      }
    });
    return true;
  };

  const port = await startProxy({
    port: options.port,
    dataDirectory: options.dataDirectory,
    allowLanguageServerRouting: false,
    ideCloudCodeRouting: true,
    handleManagement,
  });

  return { port, stop };
}
