import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BEEKNOEE_API_URL,
  BEEKNOEE_CATALOG_URLS,
  buildBeeknoeeModel,
  inferBeeknoeeApiFormat,
  isBeeknoeeUrl,
  parseBeeknoeeCatalogHtml,
  parseBeeknoeeModelsResponse,
} from '../beeknoee';
import { createModelManager } from '../modelManagement';
import { createModelActions } from '../modelActions';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function setup(
  responses: Record<string, { status: number; data: unknown }>,
  textResponses: Record<string, { status: number; text: string }> = {},
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bee-test-'));
  homes.push(home);
  const requestJson = vi.fn(async (url: string) => responses[url] || { status: 404, data: null });
  const requestText = vi.fn(async (url: string) => textResponses[url] || { status: 404, text: '' });
  const codec = {
    encryptString: (s: string) => `local-gcm:${s}`,
    decryptString: (s: string) => s.replace(/^local-gcm:/, ''),
  };
  const manager = createModelManager(home, codec, { requestJson, requestText });
  const actions = createModelActions(manager);
  return { home, requestJson, requestText, manager, actions };
}

describe('Beeknoee origin and model parsing', () => {
  it('accepts only the exact Beeknoee HTTPS origin without credentials', () => {
    expect(isBeeknoeeUrl(BEEKNOEE_API_URL)).toBe(true);
    expect(isBeeknoeeUrl('https://platform.beeknoee.com')).toBe(true);
    expect(isBeeknoeeUrl('http://platform.beeknoee.com/v1')).toBe(false);
    expect(isBeeknoeeUrl('https://platform.beeknoee.com.evil.example/v1')).toBe(false);
    expect(isBeeknoeeUrl('https://u:p@platform.beeknoee.com/v1')).toBe(false);
  });

  it('parses /v1/models metadata and builds OpenAI-compatible entries', () => {
    expect(inferBeeknoeeApiFormat('bee-tok/deepseek-v4.1-flash-1214')).toBe('openai');
    const parsed = parseBeeknoeeModelsResponse({
      data: [
        {
          id: 'bee-tok/deepseek-v4.1-flash-1214',
          context_window: 1048576,
          supports_vision: true,
          supports_thinking: true,
        },
        {
          id: 'glm-4.7-flash',
          context_window: 128000,
          supports_vision: false,
          supports_thinking: false,
        },
      ],
    });
    expect(parsed).toEqual([
      {
        id: 'bee-tok/deepseek-v4.1-flash-1214',
        displayName: 'Beeknoee · bee-tok/deepseek-v4.1-flash-1214',
        apiFormat: 'openai',
        supportsVision: true,
        supportsThinking: true,
        contextWindow: 1048576,
        reasoningEffort: 'high',
        isFree: false,
      },
      {
        id: 'glm-4.7-flash',
        displayName: 'Beeknoee · glm-4.7-flash',
        apiFormat: 'openai',
        supportsVision: false,
        supportsThinking: false,
        contextWindow: 128000,
        isFree: false,
      },
    ]);
    const built = buildBeeknoeeModel('sk-bee-test', parsed[0]);
    expect(built).toMatchObject({
      name: 'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
      displayName: 'Beeknoee · bee-tok/deepseek-v4.1-flash-1214',
      provider: 'beeknoee',
      apiFormat: 'openai',
      apiUrl: BEEKNOEE_API_URL,
      externalModelName: 'bee-tok/deepseek-v4.1-flash-1214',
      contextWindow: 1048576,
      supportsVision: true,
      supportsThinking: true,
      reasoningEffort: 'high',
      isFree: false,
    });
    expect(built.priceLabel).toBeUndefined();
  });

  it('extracts RSC pricing and sorts FREE first then cheapest to most expensive', () => {
    const payload = JSON.stringify([
      '$',
      '$L11',
      null,
      {
        initialText: [
          {
            providerModelId: 'anthropic/claude-opus-4-7',
            inputPrice: 5,
            outputPrice: 25,
            discountPercent: 0,
            pricingMode: 'TOKEN',
          },
          {
            providerModelId: 'bee-tok/deepseek-v4.1-flash-1214',
            inputPrice: 0.3,
            outputPrice: 1.2,
            discountPercent: 100,
            pricingMode: 'TOKEN',
          },
          {
            providerModelId: 'liquid/lfm-3-1.7b:free',
            inputPrice: 0.01,
            outputPrice: 0.01,
            fixedPriceVND: 5,
            discountPercent: 0,
            pricingMode: 'REQUEST',
          },
          {
            providerModelId: 'glm-4.7-flash',
            inputPrice: 0,
            outputPrice: 0,
            fixedPriceVND: 5,
            discountPercent: 0,
            pricingMode: 'REQUEST',
          },
          {
            providerModelId: 'ag/gpt-oss-120b-medium',
            inputPrice: 0.1,
            outputPrice: 0.4,
            discountPercent: 0,
            pricingMode: 'TOKEN',
          },
        ],
      },
    ]);
    const rscLine = `7:${payload}`;
    const html = `<script>self.__next_f.push([1,${JSON.stringify(rscLine)}])</script>`;
    const pricing = parseBeeknoeeCatalogHtml(html);

    expect(pricing.get('bee-tok/deepseek-v4.1-flash-1214')).toMatchObject({
      isFree: true,
      sortPrice: 0,
      priceLabel: 'FREE',
    });
    expect(pricing.get('liquid/lfm-3-1.7b:free')).toMatchObject({
      isFree: true,
      sortPrice: 5,
      priceLabel: 'FREE (5đ/req)',
    });
    expect(pricing.get('glm-4.7-flash')).toMatchObject({
      isFree: false,
      sortPrice: 5,
      priceLabel: '5đ/req',
    });
    expect(pricing.get('ag/gpt-oss-120b-medium')).toMatchObject({
      isFree: false,
      sortPrice: 130,
      priceLabel: '$0.1/$0.4',
    });
    expect(pricing.get('anthropic/claude-opus-4-7')).toMatchObject({
      isFree: false,
      sortPrice: 7800,
      priceLabel: '$5/$25',
    });

    const sorted = parseBeeknoeeModelsResponse(
      {
        data: [
          { id: 'anthropic/claude-opus-4-7' },
          { id: 'unpriced/custom' },
          { id: 'ag/gpt-oss-120b-medium' },
          { id: 'glm-4.7-flash' },
          { id: 'liquid/lfm-3-1.7b:free' },
          { id: 'bee-tok/deepseek-v4.1-flash-1214' },
        ],
      },
      pricing,
    );
    expect(sorted.map((m) => m.id)).toEqual([
      'bee-tok/deepseek-v4.1-flash-1214',
      'liquid/lfm-3-1.7b:free',
      'glm-4.7-flash',
      'ag/gpt-oss-120b-medium',
      'anthropic/claude-opus-4-7',
      'unpriced/custom',
    ]);
  });
});

describe('Beeknoee and Xingchi coexistence', () => {
  it('preserves encrypted Xingchi models during syncBeeknoee and vice versa', async () => {
    const f = setup({
      'https://api.xingchiapi.com/v1/models': {
        status: 200,
        data: { data: [{ id: 'gpt-6.3-astra' }] },
      },
      'https://api.xingchiapi.com/v1/usage': {
        status: 200,
        data: { remaining: 10, unit: 'USD' },
      },
      'https://platform.beeknoee.com/v1/models': {
        status: 200,
        data: {
          data: [
            {
              id: 'bee-tok/deepseek-v4.1-flash-1214',
              context_window: 1048576,
              supports_vision: true,
              supports_thinking: true,
            },
            {
              id: 'glm-4.7-flash',
              context_window: 128000,
              supports_vision: false,
              supports_thinking: false,
            },
          ],
        },
      },
    });

    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-xc-secret' });
    const beeRes = (await f.actions['storage:sync-beeknoee']({
      apiKey: 'sk-bee-secret',
      models: ['bee-tok/deepseek-v4.1-flash-1214'],
    })) as { success: boolean; count: number; models: { name: string; apiKey: string }[] };

    expect(beeRes.success).toBe(true);
    expect(beeRes.count).toBe(1);
    expect(beeRes.models[0]).toMatchObject({
      name: 'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
      apiKey: '********',
    });
    expect(JSON.stringify(beeRes)).not.toContain('sk-bee-secret');

    const storedAfterBee = f.manager.store.read();
    expect(storedAfterBee.map((m) => m.name)).toEqual([
      'models/xingchi/gpt-6.3-astra',
      'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
    ]);
    expect(storedAfterBee[0].apiKey).toBe('local-gcm:sk-xc-secret');
    expect(storedAfterBee[1].apiKey).toBe('local-gcm:sk-bee-secret');

    // Syncing Xingchi afterwards preserves Beeknoee models untouched
    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-xc-secret-2' });
    const storedAfterXc = f.manager.store.read();
    expect(storedAfterXc.map((m) => m.name).sort()).toEqual([
      'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
      'models/xingchi/gpt-6.3-astra',
    ]);
    expect(storedAfterXc.find((m) => m.provider === 'beeknoee')?.apiKey).toBe('local-gcm:sk-bee-secret');
  });

  it('adds an explicit Beeknoee model and updates its reasoningEffort cleanly', async () => {
    const f = setup({});
    const added = (await f.actions['storage:add-beeknoee-model']({
      modelId: 'bee-tok/deepseek-v4.1-flash-1214',
      apiKey: 'sk-bee-key',
      reasoningEffort: 'xhigh',
    })) as { success: boolean; model: { name: string; reasoningEffort: string; apiKey: string } };
    expect(added.success).toBe(true);
    expect(added.model).toMatchObject({
      name: 'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
      reasoningEffort: 'xhigh',
      apiKey: '********',
    });

    const effortRes = (await f.actions['storage:set-xingchi-effort']({
      effort: 'medium',
      provider: 'beeknoee',
    })) as { success: boolean; effort: string; updated: number };
    expect(effortRes).toEqual({ success: true, effort: 'medium', updated: 1 });
    expect(f.manager.store.read()[0].reasoningEffort).toBe('medium');
  });

  it('probes a saved Beeknoee model by name without overriding apiUrl to Xingchi', async () => {
    const f = setup({
      'https://platform.beeknoee.com/v1/models': {
        status: 200,
        data: { data: [{ id: 'bee-tok/deepseek-v4.1-flash-1214' }] },
      },
    });
    await f.actions['storage:add-beeknoee-model']({
      modelId: 'bee-tok/deepseek-v4.1-flash-1214',
      apiKey: 'sk-bee-key',
    });
    const res = (await f.actions['storage:test-model-connection']({
      name: 'models/beeknoee/bee-tok-deepseek-v4.1-flash-1214',
      externalModelName: 'bee-tok/deepseek-v4.1-flash-1214',
    })) as { success: boolean; message: string };
    expect(res.success).toBe(true);
    expect(res.message).toContain('Beeknoee catalog');
    expect(f.requestJson).toHaveBeenCalledWith(
      'https://platform.beeknoee.com/v1/models',
      { Authorization: 'Bearer sk-bee-key' },
      undefined,
    );
  });

  it('orders synced Beeknoee models free-first then cheapest-to-most-expensive while preserving Xingchi', async () => {
    const rscLine = `7:${JSON.stringify([
      '$',
      '$L11',
      null,
      {
        initialText: [
          { providerModelId: 'expensive/model', inputPrice: 5, outputPrice: 25, pricingMode: 'TOKEN' },
          { providerModelId: 'cheap/model', inputPrice: 0.1, outputPrice: 0.4, pricingMode: 'TOKEN' },
          { providerModelId: 'free/zero-pct', inputPrice: 0.3, outputPrice: 1.2, discountPercent: 100, pricingMode: 'TOKEN' },
          { providerModelId: 'free/req:free', inputPrice: 0.01, fixedPriceVND: 5, pricingMode: 'REQUEST' },
        ],
      },
    ])}`;
    const html = `<script>self.__next_f.push([1,${JSON.stringify(rscLine)}])</script>`;
    const f = setup(
      {
        'https://api.xingchiapi.com/v1/models': { status: 200, data: { data: [{ id: 'gpt-6.3-astra' }] } },
        'https://api.xingchiapi.com/v1/usage': { status: 200, data: { remaining: 10, unit: 'USD' } },
        'https://platform.beeknoee.com/v1/models': {
          status: 200,
          data: {
            data: [
              { id: 'expensive/model' },
              { id: 'unpriced/model' },
              { id: 'cheap/model' },
              { id: 'free/req:free' },
              { id: 'free/zero-pct' },
            ],
          },
        },
      },
      {
        [BEEKNOEE_CATALOG_URLS[0]]: { status: 200, text: html },
      },
    );

    await f.actions['storage:sync-xingchi']({ apiKey: 'sk-xc' });
    await f.actions['storage:sync-beeknoee']({ apiKey: 'sk-bee' });

    const saved = f.manager.store.read();
    expect(saved.map((m) => m.externalModelName)).toEqual([
      'gpt-6.3-astra',
      'free/zero-pct',
      'free/req:free',
      'cheap/model',
      'expensive/model',
      'unpriced/model',
    ]);
    expect(saved.find((m) => m.externalModelName === 'free/zero-pct')?.priceLabel).toBe('FREE');
    expect(saved.find((m) => m.externalModelName === 'cheap/model')?.priceLabel).toBe('$0.1/$0.4');
  });
});
