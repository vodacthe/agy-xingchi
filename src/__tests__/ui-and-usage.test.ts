import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const customPreloadCode = ts.transpileModule(readFileSync(resolve('src/customPreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const usagePreloadCode = ts.transpileModule(readFileSync(resolve('src/contextUsagePreload.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const windows: JSDOM[] = [];
const settle = () => new Promise<void>((done) => setImmediate(done));

afterEach(() => {
  for (const dom of windows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});

describe('Xingchi Settings UI and View Usage popup', () => {
  it('syncs via API key input and shows per-row USD quota without leaking key in DOM', async () => {
    const dom = new JSDOM('<!doctype html><html><body><section id="settings"><h2>Models &amp; Usage</h2></section></body></html>', {
      url: 'http://127.0.0.1:54321/settings',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    windows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const models: any[] = [];
    const handlers: Record<string, (...args: any[]) => unknown> = {
      'storage:get-custom-models': () => structuredClone(models),
      'storage:sync-xingchi': (input) => {
        expect(input.apiKey).toBe('sk-live-test');
        models.push({
          name: 'models/xingchi/gpt-6.1-sol',
          displayName: 'Xingchi · gpt-6.1-sol',
          provider: 'xingchi',
          apiUrl: 'https://api.xingchiapi.com/v1',
          apiFormat: 'responses',
          apiKey: '********',
          externalModelName: 'gpt-6.1-sol',
          enabled: true,
        });
        return { success: true, count: 1, quota: { remaining: 75, used: 25, limit: 100, unit: 'USD', source: 'budget' } };
      },
      'storage:add-xingchi-model': (input) => {
        models.push({
          name: `models/xingchi/${input.modelId}`,
          displayName: `Xingchi · ${input.modelId}`,
          provider: 'xingchi',
          apiUrl: 'https://api.xingchiapi.com/v1',
          apiFormat: input.apiFormat,
          apiKey: '********',
          externalModelName: input.modelId,
          enabled: true,
        });
        return { success: true };
      },
      'storage:get-model-quota': () => ({ success: true, quota: { remaining: 74.5, unit: 'USD', source: 'balance' } }),
      'storage:test-model-connection': () => ({ success: true, message: 'Connected' }),
      'storage:test-model-generation': () => ({ success: true, message: 'OK (10 ms)' }),
    };
    const invoke = vi.fn((channel: string, ...args: unknown[]) => Promise.resolve(handlers[channel](...args)));
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error(`Unexpected module ${name}`);
        return { ipcRenderer: { invoke } };
      },
      fetch: vi.fn(async () => new Response('{"models":{}}', { headers: { 'content-type': 'application/json' } })),
    });
    runInContext(customPreloadCode, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    const input = dom.window.document.getElementById('agy-xingchi-key') as HTMLInputElement;
    input.value = 'sk-live-test';
    const syncBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent === 'Save & Sync Models')!;
    syncBtn.click();
    await settle();
    await settle();

    expect(input.value).toBe('');
    const section = dom.window.document.getElementById('agy-xingchi-section')!;
    expect(section.textContent).toContain('$75.00 USD');
    expect(section.textContent).toContain('Xingchi · gpt-6.1-sol');

    const getQuotaBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Get quota')!;
    getQuotaBtn.click();
    await settle();
    expect(section.querySelector('[data-model-name="models/xingchi/gpt-6.1-sol"] [role="status"]')!.textContent).toBe(
      'Balance remaining: $74.50 USD',
    );

    const modelIdInput = dom.window.document.getElementById('agy-xingchi-model-id') as HTMLInputElement;
    const formatSelect = dom.window.document.getElementById('agy-xingchi-format') as HTMLSelectElement;
    const effortSelect = dom.window.document.getElementById('agy-xingchi-effort') as HTMLSelectElement;
    modelIdInput.value = 'gpt-6.3-astra';
    formatSelect.value = 'responses';
    effortSelect.value = 'medium';
    const addBtn = [...section.querySelectorAll('button')].find((b) => b.textContent === 'Add model')!;
    addBtn.click();
    await settle();
    await settle();
    expect(invoke).toHaveBeenCalledWith('storage:add-xingchi-model', {
      modelId: 'gpt-6.3-astra',
      apiFormat: 'responses',
      reasoningEffort: 'medium',
    });
    expect(modelIdInput.value).toBe('');
    expect(section.textContent).toContain('Xingchi · gpt-6.3-astra');
  });

  it('replaces native Google View Usage popup with selected Xingchi USD budget and restores cleanly', async () => {
    const html =
      '<div data-testid="agent-input-box"><textarea></textarea><button data-testid="model-selector-trigger">Xingchi · gpt-6.1-sol</button></div>';
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
      url: 'https://app.example/c/aaaaaaaa-1111-2222-3333-444444444444',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    windows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
    const budgets: { name: unknown; resolve: (v: any) => void }[] = [];
    const invoke = vi.fn((channel: string, payload?: unknown) => {
      if (channel === 'storage:get-custom-models') {
        return Promise.resolve([
          { name: 'models/xingchi/gpt-6.1-sol', displayName: 'Xingchi · gpt-6.1-sol', apiUrl: 'https://api.xingchiapi.com/v1', enabled: true },
        ]);
      }
      if (channel === 'storage:get-chat-context-usage') return Promise.resolve({ conversationId: '', source: 'unavailable' });
      if (channel === 'storage:get-model-quota') return new Promise((resolve) => budgets.push({ name: payload, resolve }));
      return Promise.resolve({});
    });
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error(`Unexpected module ${name}`);
        return { ipcRenderer: { invoke } };
      },
    });
    runInContext(usagePreloadCode, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    dom.window.document.body.insertAdjacentHTML(
      'beforeend',
      '<div role="menu" data-radix-menu-sub-content="" data-state="open"><div>Usage</div><section id="native-quota">Gemini Models Weekly 60% left</section></div>',
    );
    await vi.waitFor(() => expect(budgets).toHaveLength(1));
    expect(budgets[0].name).toBe('models/xingchi/gpt-6.1-sol');
    expect(dom.window.document.querySelector<HTMLElement>('#native-quota')!.hidden).toBe(true);
    budgets[0].resolve({ success: true, quota: { remaining: 50, limit: 100, used: 50, unit: 'USD', source: 'budget' } });
    const panel = () => dom.window.document.querySelector<HTMLElement>('[data-agy-budget-panel]')!;
    await vi.waitFor(() => expect(panel().textContent).toContain('$50.00 USD'));

    dom.window.document.querySelector('[data-testid="model-selector-trigger"]')!.textContent = 'Gemini 4 Neon';
    dom.window.dispatchEvent(new dom.window.Event('focus'));
    expect(panel()).toBeNull();
    expect(dom.window.document.querySelector<HTMLElement>('#native-quota')!.hidden).toBe(false);
  });
});

describe('Xingchi model picker grouping submenu', () => {
  it('collapses multiple Xingchi items into one expandable Xingchi submenu row and ungroups during search', async () => {
    const html = `
      <button data-testid="model-selector-trigger" data-model-label="Xingchi · gpt-6.1-sol"><span>Xingchi · gpt-6.1-sol</span><svg id="chevron"></svg></button>
      <div role="menu" data-state="open">
        <div>Model</div>
        <button role="menuitem" data-model-label="Gemini 4 Neon Medium">Gemini 4 Neon Medium</button>
        <button role="menuitem" data-model-label="Orchestrator">Orchestrator Gemini 4 Neon High</button>
        <button role="menuitem" data-model-label="Xingchi · gpt-6.1-sol">Xingchi · gpt-6.1-sol</button>
        <button role="menuitem" data-model-label="Xingchi · gpt-6.3-astra">Xingchi · gpt-6.3-astra</button>
        <button role="menuitem" data-model-label="Xingchi · gpt-5.6">Xingchi · gpt-5.6</button>
        <button role="menuitem">View Usage</button>
      </div>
    `;
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
      url: 'http://127.0.0.1:54321/workspace',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    windows.push(dom);
    await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'storage:get-custom-models') {
        return [{ name: 'models/xingchi/gpt-6.1-sol', displayName: 'Xingchi · gpt-6.1-sol', provider: 'xingchi', reasoningEffort: 'high', enabled: true }];
      }
      if (channel === 'storage:set-xingchi-effort') return { success: true, ...(payload as object) };
      if (channel === 'storage:get-last-proxy-error') {
        return {
          success: true,
          error: {
            timestamp: Date.now(),
            model: 'gpt-6.1-sol',
            status: 403,
            message: 'XingchiAPI rejected this client (HTTP 403 client_not_allowed).',
          },
        };
      }
      return [];
    });
    Object.assign(dom.getInternalVMContext(), {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error(`Unexpected module ${name}`);
        return { ipcRenderer: { invoke } };
      },
      fetch: vi.fn(async () => new Response('{"models":{}}', { headers: { 'content-type': 'application/json' } })),
    });

    const solBtn = dom.window.document.querySelector<HTMLElement>('[role="menu"] [data-model-label="Xingchi · gpt-6.1-sol"]')!;
    const astraBtn = dom.window.document.querySelector<HTMLElement>('[role="menu"] [data-model-label="Xingchi · gpt-6.3-astra"]')!;
    const gpt56Btn = dom.window.document.querySelector<HTMLElement>('[role="menu"] [data-model-label="Xingchi · gpt-5.6"]')!;
    const astraSpy = vi.fn();
    astraBtn.addEventListener('click', astraSpy);

    runInContext(customPreloadCode, dom.getInternalVMContext());
    dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    await settle();

    expect(solBtn.style.display).toBe('none');
    expect(astraBtn.style.display).toBe('none');
    expect(gpt56Btn.style.display).toBe('none');

    const groupTrigger = dom.window.document.querySelector<HTMLButtonElement>('[data-testid="agy-xingchi-group-trigger"]')!;
    expect(groupTrigger).toBeTruthy();
    expect(groupTrigger.hidden).toBe(false);
    expect(groupTrigger.querySelector('[data-testid="agy-xingchi-logo"]')).toBeTruthy();
    expect(groupTrigger.textContent).toContain('Xingchi');
    expect(groupTrigger.textContent).toContain('gpt-6.1-sol');
    expect(groupTrigger.textContent).toContain('✓');

    const triggerBtn = dom.window.document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]')!;
    const triggerBadge = () => triggerBtn.querySelector<HTMLElement>('[data-agy-effort-badge]');
    expect(triggerBtn.firstElementChild?.matches('svg.agy-xc-logo')).toBe(true);
    expect(triggerBadge()?.textContent).toBe(' · high');
    expect(triggerBadge()?.nextElementSibling?.id).toBe('chevron');

    groupTrigger.click();
    const flyout = dom.window.document.querySelector<HTMLElement>('[data-testid="agy-xingchi-flyout"]')!;
    expect(flyout).toBeTruthy();
    const mediumPill = flyout.querySelector<HTMLButtonElement>('.agy-xc-effort-pill[data-effort="medium"]')!;
    expect(mediumPill).toBeTruthy();
    mediumPill.click();
    await settle();
    expect(invoke).toHaveBeenCalledWith('storage:set-xingchi-effort', { effort: 'medium' });
    expect(mediumPill.getAttribute('aria-pressed')).toBe('true');
    expect(triggerBadge()?.textContent).toBe(' · medium');
    expect(triggerBtn.querySelectorAll('.agy-xc-logo')).toHaveLength(1);
    expect(groupTrigger.textContent).toContain('gpt-6.1-sol · medium');

    const flyoutItems = Array.from(flyout.querySelectorAll<HTMLButtonElement>('.agy-xc-flyout-item'));
    expect(flyoutItems.map((b) => b.dataset.modelLabel)).toEqual([
      'Xingchi · gpt-6.1-sol',
      'Xingchi · gpt-6.3-astra',
      'Xingchi · gpt-5.6',
    ]);

    flyoutItems[1].click();
    expect(astraSpy).toHaveBeenCalledTimes(1);
    expect(dom.window.document.querySelector('[data-testid="agy-xingchi-flyout"]')).toBeNull();

    const searchInput = dom.window.document.querySelector<HTMLInputElement>('.agy-model-search-input')!;
    searchInput.value = 'astra';
    searchInput.dispatchEvent(new dom.window.Event('input'));
    expect(groupTrigger.hidden).toBe(true);
    expect(astraBtn.style.display).not.toBe('none');
    expect(gpt56Btn.style.display).toBe('none');

    searchInput.value = '';
    searchInput.dispatchEvent(new dom.window.Event('input'));
    expect(groupTrigger.hidden).toBe(false);
    expect(astraBtn.style.display).toBe('none');
    expect(gpt56Btn.style.display).toBe('none');

    dom.window.document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="chat-err"><div>Error Agent execution terminated due to error.</div><div>Error ID: acb-123</div></div>',
    );
    await vi.waitFor(() => {
      const detail = dom.window.document.querySelector<HTMLElement>('[data-testid="agy-xingchi-error-detail"]');
      expect(detail?.textContent).toContain('HTTP 403');
      expect(detail?.textContent).toContain('client_not_allowed');
    });

    // Switching to a non-Xingchi model removes the effort badge from the composer trigger
    triggerBtn.setAttribute('data-model-label', 'Gemini 4 Neon');
    triggerBtn.querySelector('span')!.textContent = 'Gemini 4 Neon';
    await vi.waitFor(() => expect(triggerBadge()).toBeNull());
    expect(triggerBtn.querySelector('.agy-xc-logo')).toBeNull();
  });
});
