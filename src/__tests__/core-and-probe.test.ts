import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { getTranslator, translateRequest, translateResponse, getProviderUrl, getProviderHeaders } from '../proxy/registry';
import { runGenerationProbe } from '../generationProbe';
import { loadCustomModels } from '../proxy';
import * as cryptoStore from '../cryptoStore';
import { ModelStore } from '../modelStore';

const servers: http.Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((done) => s.close(() => done()));
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function startUpstream(handler: http.RequestListener): Promise<{ port: number; requests: any[] }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, requests };
}

describe('protocol translators and URL normalization', () => {
  it('resolves /responses, /chat/completions, and /messages cleanly from /v1 base', () => {
    expect(getProviderUrl('https://api.xingchiapi.com/v1', 'gpt-6.1-sol', true, getTranslator('xingchi', 'responses'))).toBe(
      'https://api.xingchiapi.com/v1/responses',
    );
    expect(getProviderUrl('https://api.xingchiapi.com/v1', 'deepseek-r1', false, getTranslator('xingchi', 'openai'))).toBe(
      'https://api.xingchiapi.com/v1/chat/completions',
    );
    expect(getProviderUrl('https://api.xingchiapi.com/v1', 'claude-opus-4-6', true, getTranslator('xingchi', 'anthropic'))).toBe(
      'https://api.xingchiapi.com/v1/messages',
    );
  });

  it('sets proper auth headers per format without leaking encrypted markers', () => {
    const responsesHeaders = getProviderHeaders('xingchi', 'sk-test', 'responses');
    expect(responsesHeaders).toMatchObject({ Authorization: 'Bearer sk-test' });
    expect(responsesHeaders['User-Agent']).toMatch(/^opencode\/\d+\.\d+\.\d+$/);
    expect(getProviderHeaders('xingchi', 'sk-test', 'anthropic')).toMatchObject({
      'x-api-key': 'sk-test',
      'anthropic-version': '2023-06-01',
    });
    expect(() => getProviderHeaders('xingchi', 'local-gcm:broken', 'responses')).toThrow(/decrypted/i);
  });

  it('translates basic Gemini request/response for responses and openai', () => {
    const req = translateRequest('xingchi', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'gpt-6.1-sol', 'responses');
    expect(req).toMatchObject({ model: 'gpt-6.1-sol' });
    const res = translateResponse(
      'xingchi',
      { id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] },
      'k1',
      'responses',
    ) as { candidates: { content: { parts: { text: string }[] } }[] };
    expect(res.candidates[0].content.parts[0].text).toBe('OK');
  });
});

describe('Responses streaming generation probe', () => {
  it('sends stream:true for Responses format and accepts SSE text output', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.output_text.delta","delta":"OK"}\n\n' +
          'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}}\n\n',
      );
    });
    const result = await runGenerationProbe({
      name: 'models/xingchi/gpt-6.1-sol',
      displayName: 'Xingchi · gpt-6.1-sol',
      description: '',
      provider: 'xingchi',
      apiFormat: 'responses',
      apiUrl: `http://127.0.0.1:${upstream.port}/v1`,
      apiKey: 'sk-test',
      externalModelName: 'gpt-6.1-sol',
    });
    expect(upstream.requests[0].body.stream).toBe(true);
    expect(result.success).toBe(true);
  });

  it('fails when Responses SSE contains only reasoning with no visible text', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}\n\n' +
          'data: {"type":"response.completed","response":{"output":[]}}\n\n',
      );
    });
    const result = await runGenerationProbe({
      name: 'models/xingchi/gpt-6.1-sol',
      displayName: 'Xingchi · gpt-6.1-sol',
      description: '',
      provider: 'xingchi',
      apiFormat: 'responses',
      apiUrl: `http://127.0.0.1:${upstream.port}/v1`,
      apiKey: 'sk-test',
      externalModelName: 'gpt-6.1-sol',
    });
    expect(result.success).toBe(false);
  });

  it('classifies Xingchi 403 client_not_allowed and 400 chat_completions_disabled cleanly without leaking raw body', async () => {
    const { classifyXingchiError } = await import('../proxy/customRequest');
    const cna = classifyXingchiError(403, JSON.stringify({ error: { code: 'client_not_allowed', message: 'secret-body' } }));
    expect(cna).toContain('HTTP 403 client_not_allowed');
    expect(cna).not.toContain('secret-body');

    const ccd = classifyXingchiError(400, JSON.stringify({ error: { code: 'chat_completions_disabled', message: 'secret-body' } }));
    expect(ccd).toContain('responses');
    expect(ccd).not.toContain('secret-body');

    expect(classifyXingchiError(429, '{}')).toBeUndefined();
  });

  it('extracts concise upstream error messages while redacting sk- secrets and forces stream:true for Xingchi responses', async () => {
    const { extractUpstreamErrorSummary, runCustomModelRequest } = await import('../proxy/customRequest');
    expect(
      extractUpstreamErrorSummary(
        JSON.stringify({
          error: { message: 'Model "gpt-6.1-sol" not found for sk-1234567890abcdef', type: 'model_not_found' },
        }),
      ),
    ).toBe('Model "gpt-6.1-sol" not found for [redacted] (model_not_found)');

    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        'data: {"type":"response.output_text.delta","delta":"Hel"}\n\n' +
          'data: {"type":"response.output_text.delta","delta":"lo"}\n\n' +
          'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"Hello"}]}]}}\n\n',
      );
    });
    const chunks: Buffer[] = [];
    const { Writable } = await import('node:stream');
    const mockRes = Object.assign(
      new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          cb();
        },
      }),
      {
        statusCode: 200,
        headersSent: false,
        writeHead(status: number) {
          this.statusCode = status;
          this.headersSent = true;
          return this;
        },
      },
    );
    await runCustomModelRequest(
      mockRes as unknown as http.ServerResponse,
      {
        name: 'models/xingchi/gpt-6.1-sol',
        displayName: 'Xingchi · gpt-6.1-sol',
        description: '',
        provider: 'xingchi',
        apiFormat: 'responses',
        apiUrl: `http://127.0.0.1:${upstream.port}/v1`,
        apiKey: 'sk-test',
        externalModelName: 'gpt-6.1-sol',
        enabled: true,
      },
      { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      false,
      [],
      false,
    );
    expect(upstream.requests[0].body.stream).toBe(true);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    expect(parsed.candidates[0].content.parts[0].text).toBe('Hello');
  });
});

describe('cross-runtime local-gcm encryption and clean empty config', () => {
  it('encrypts with local-gcm: and round-trips without sample mock models', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-xc-crypto-'));
    dirs.push(dir);
    cryptoStore.configureCredentialDirectory(dir);
    const cipher = cryptoStore.encryptString('sk-shared-secret');
    expect(cipher.startsWith('local-gcm:')).toBe(true);
    expect(cryptoStore.decryptString(cipher)).toBe('sk-shared-secret');

    const store = new ModelStore(path.join(dir, 'custom_models.json'), cryptoStore);
    expect(store.read()).toEqual([]);
    store.save({
      name: 'models/xingchi/gpt-6.1-sol',
      provider: 'xingchi',
      apiFormat: 'responses',
      apiUrl: 'https://api.xingchiapi.com/v1',
      apiKey: 'sk-shared-secret',
      externalModelName: 'gpt-6.1-sol',
    });
    const raw = fs.readFileSync(path.join(dir, 'custom_models.json'), 'utf8');
    expect(raw).not.toContain('sk-shared-secret');
    expect(store.list()[0].apiKey).toBe('********');
    vi.restoreAllMocks();
    expect(typeof loadCustomModels).toBe('function');
  });
});
