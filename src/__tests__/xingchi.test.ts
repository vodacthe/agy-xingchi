import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inferXingchiApiFormat, isXingchiUrl } from '../xingchi';
import { createModelManager } from '../modelManagement';
import { createModelActions } from '../modelActions';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function setup(responses: Record<string, { status: number; data: unknown }>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-xc-test-'));
  homes.push(home);
  const requestJson = vi.fn(async (url: string) => {
    return responses[url] || { status: 404, data: null };
  });
  const codec = {
    encryptString: (s: string) => `sealed:${s}`,
    decryptString: (s: string) => s.replace(/^sealed:/, ''),
  };
  const manager = createModelManager(home, codec, { requestJson });
  const actions = createModelActions(manager);
  return { home, requestJson, manager, actions };
}

describe('Xingchi origin and format inference', () => {
  it('accepts only the exact Xingchi HTTPS origin without embedded credentials', () => {
    expect(isXingchiUrl('https://api.xingchiapi.com/v1')).toBe(true);
    expect(isXingchiUrl('https://api.xingchiapi.com')).toBe(true);
    expect(isXingchiUrl('http://api.xingchiapi.com/v1')).toBe(false);
    expect(isXingchiUrl('https://api.xingchiapi.com.evil.example/v1')).toBe(false);
    expect(isXingchiUrl('https://user:pass@api.xingchiapi.com/v1')).toBe(false);
  });

  it('infers responses for GPT-5+/o-series/codex, anthropic for Claude, openai otherwise', () => {
    expect(inferXingchiApiFormat('gpt-6.1-sol')).toBe('responses');
    expect(inferXingchiApiFormat('gpt-5.2')).toBe('responses');
    expect(inferXingchiApiFormat('o3-pro')).toBe('responses');
    expect(inferXingchiApiFormat('claude-opus-4-6')).toBe('anthropic');
    expect(inferXingchiApiFormat('deepseek-r1')).toBe('openai');
  });
});

describe('Xingchi sync and USD budget quota', () => {
  it('syncs discovered models cleanly and reports budget without exposing secrets', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': {
        status: 200,
        data: { data: [{ id: 'gpt-6.1-sol' }, { id: 'claude-opus-4-6' }] },
      },
      'https://api.xingchiapi.com/v1/usage': {
        status: 200,
        data: { quota: { limit: 100, used: 25, remaining: 75, unit: 'USD' }, secret: 'sk-private' },
      },
    });
    const res = (await f.actions['storage:sync-xingchi']({ apiKey: 'sk-private' })) as {
      success: boolean;
      count: number;
      quota?: { remaining: number; limit?: number; used?: number; source: string };
      models: { apiKey: string; apiFormat: string }[];
    };
    expect(res.success).toBe(true);
    expect(res.count).toBe(2);
    expect(res.models.map((m) => m.apiFormat)).toEqual(['responses', 'anthropic']);
    expect(res.models.every((m) => m.apiKey === '********')).toBe(true);
    expect(res.quota).toMatchObject({ remaining: 75, limit: 100, used: 25, source: 'budget' });
    expect(JSON.stringify(res)).not.toContain('sk-private');
  });

  it('computes remaining from limit minus used and clamps overspend', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.1-sol' }] } },
      'https://api.xingchiapi.com/v1/usage': { status: 200, data: { quota: { limit: 10, used: 12, unit: 'USD' } } },
    });
    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-test' });
    expect(await f.actions['storage:get-model-quota']()).toMatchObject({
      success: true,
      quota: { remaining: 0, limit: 10, used: 12, unit: 'USD' },
    });
  });

  it('supports wallet balance without inventing a budget total', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.1-sol' }] } },
      'https://api.xingchiapi.com/v1/usage': { status: 200, data: { remaining: 20.25, balance: 20.25, unit: 'USD' } },
    });
    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-test' });
    const quota = (await f.actions['storage:get-model-quota']()) as { quota: Record<string, unknown> };
    expect(quota.quota).toEqual({ remaining: 20.25, unit: 'USD', source: 'balance' });
  });

  it.each([null, {}, { mode: 'unrestricted' }, { quota: { remaining: -1 } }, { quota: { remaining: 1, unit: 'CNY' } }])(
    'rejects missing or invalid budget payload: %j',
    async (usageData) => {
      const f = setup({
        'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.1-sol' }] } },
        'https://api.xingchiapi.com/v1/usage': { status: 200, data: usageData },
      });
      await f.actions['storage:sync-xingchi']({ apiKey: 'sk-test' });
      await expect(f.actions['storage:get-model-quota']()).rejects.toThrow(/budget/i);
    },
  );

  it('sanitizes HTTP 401/403 quota errors without leaking response text', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.1-sol' }] } },
      'https://api.xingchiapi.com/v1/usage': { status: 401, data: { error: 'sk-leak' } },
    });
    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-leak' });
    await expect(f.actions['storage:get-model-quota']()).rejects.toThrow('HTTP 401');
  });

  it('replaces legacy non-Xingchi providers during sync without validation errors', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.1-sol' }] } },
      'https://api.xingchiapi.com/v1/usage': { status: 200, data: { remaining: 12.5, unit: 'USD' } },
    });
    fs.writeFileSync(
      path.join(f.home, 'custom_models.json'),
      JSON.stringify({
        models: [
          {
            name: 'models/gpt-4o',
            provider: 'openai',
            apiUrl: 'https://api.openai.com/v1/chat/completions',
            apiKey: 'old-key',
            externalModelName: 'gpt-4o',
          },
          {
            name: 'models/claude-3-5-sonnet',
            provider: 'anthropic',
            apiUrl: 'https://api.anthropic.com/v1/messages',
            apiKey: 'old-key',
            externalModelName: 'claude-3-5-sonnet-latest',
          },
          {
            name: 'models/llama3',
            provider: 'ollama',
            apiUrl: 'http://localhost:11434/v1/chat/completions',
            externalModelName: 'llama3',
          },
        ],
      }),
    );
    const res = (await f.actions['storage:sync-xingchi']({ apiKey: 'sk-fresh' })) as { success: boolean; count: number };
    expect(res.success).toBe(true);
    expect(res.count).toBe(1);
    const saved = f.manager.store.read();
    expect(saved.map((entry) => entry.provider)).toEqual(['xingchi']);
  });

  it('refuses non-Xingchi saved origins before issuing HTTP calls', async () => {
    const f = setup({});
    f.manager.saveModel({
      name: 'models/evil',
      provider: 'custom',
      apiFormat: 'openai',
      apiUrl: 'https://api.xingchiapi.com.evil.example/v1',
      apiKey: 'sk-secret',
      externalModelName: 'gpt-6.1-sol',
    });
    await expect(f.actions['storage:get-model-quota']('models/evil')).rejects.toThrow(/Xingchi/i);
    expect(f.requestJson).not.toHaveBeenCalled();
  });
});
