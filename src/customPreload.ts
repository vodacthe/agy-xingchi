/** Streamlined XingchiAPI UI and model picker integration for Antigravity Desktop. Sandboxed: imports Electron only. */
import { ipcRenderer } from 'electron';

interface CustomModelEntry {
  name: string;
  displayName?: string;
  description?: string;
  provider: string;
  apiKey: string;
  apiUrl: string;
  externalModelName: string;
  apiFormat?: string;
  reasoningEffort?: string;
  enabled?: boolean;
  isFree?: boolean;
  sortPrice?: number;
  priceLabel?: string;
  nativeCatalogId?: string;
  nativeModelId?: string;
  nativePickerAvailable?: boolean;
  nativeContextWindow?: number;
  nativeMaxOutputTokens?: number;
  nativeModelExperiments?: Record<string, unknown>;
  [key: string]: unknown;
}

interface BudgetQuota {
  remaining: number;
  limit?: number;
  used?: number;
  unit: 'USD';
  source: 'budget' | 'balance';
}

interface ActionResult {
  success: boolean;
  error?: string;
  message?: string;
  count?: number;
  status?: number;
  quota?: BudgetQuota;
}

const storageAPI = {
  getCustomModels: (): Promise<CustomModelEntry[]> => ipcRenderer.invoke('storage:get-custom-models'),
  saveCustomModel: (model: CustomModelEntry): Promise<ActionResult> =>
    ipcRenderer.invoke('storage:save-custom-model', model),
  deleteCustomModel: (name: string): Promise<ActionResult> => ipcRenderer.invoke('storage:delete-custom-model', name),
  syncXingchi: (input: { apiKey?: string }): Promise<ActionResult> => ipcRenderer.invoke('storage:sync-xingchi', input),
  addXingchiModel: (input: {
    modelId: string;
    displayName?: string;
    apiFormat?: string;
    reasoningEffort?: string;
    apiKey?: string;
  }): Promise<ActionResult> => ipcRenderer.invoke('storage:add-xingchi-model', input),
  syncBeeknoee: (input: { apiKey?: string; models?: string[] }): Promise<ActionResult> =>
    ipcRenderer.invoke('storage:sync-beeknoee', input),
  addBeeknoeeModel: (input: {
    modelId: string;
    displayName?: string;
    apiFormat?: string;
    reasoningEffort?: string;
    apiKey?: string;
  }): Promise<ActionResult> => ipcRenderer.invoke('storage:add-beeknoee-model', input),
  getModelQuota: (name?: string): Promise<ActionResult> => ipcRenderer.invoke('storage:get-model-quota', name),
  testModelConnection: (model: Partial<CustomModelEntry>): Promise<ActionResult> =>
    ipcRenderer.invoke('storage:test-model-connection', model),
  testModelGeneration: (model: Partial<CustomModelEntry>): Promise<ActionResult> =>
    ipcRenderer.invoke('storage:test-model-generation', model),
  setXingchiEffort: (input: {
    effort: string;
    name?: string;
    provider?: string;
  }): Promise<ActionResult & { effort?: string; updated?: number }> =>
    ipcRenderer.invoke('storage:set-xingchi-effort', input),
  getLastProxyError: (): Promise<{
    success: boolean;
    error?: { timestamp: number; model: string; displayName?: string; status: number; message: string } | null;
  }> => ipcRenderer.invoke('storage:get-last-proxy-error'),
};

window.addEventListener('DOMContentLoaded', () => {
  let renderVersion = 0;
  let currentEffort = 'high';
  let effortVersion = 0;
  let effortLoaded = false;
  let effortLoading = false;

  const element = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = '',
    text = '',
  ): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };

  const setStatus = (target: HTMLElement, text: string, error = false): void => {
    target.textContent = text;
    target.className = `agy-status${error ? ' agy-error' : ''}`;
  };

  const statusNode = (): HTMLElement => {
    const node = element('div', 'agy-status');
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    return node;
  };

  const formatBudgetSummary = (quota: BudgetQuota): string => {
    const money = (amount: number) => `$${amount.toFixed(2)}`;
    let summary = `${quota.source === 'budget' ? 'Budget' : 'Balance'} remaining: ${money(quota.remaining)} USD`;
    if (quota.used !== undefined && quota.limit !== undefined) {
      summary += ` · used ${money(quota.used)} / ${money(quota.limit)}`;
    } else if (quota.limit !== undefined) {
      summary += ` · budget ${money(quota.limit)}`;
    } else if (quota.used !== undefined) {
      summary += ` · used ${money(quota.used)}`;
    }
    return summary;
  };

  function actionButton(
    label: string,
    action: () => void | Promise<void>,
    status?: HTMLElement,
    primary = false,
  ): HTMLButtonElement {
    const node = element('button', `agy-btn${primary ? ' agy-primary' : ''}`, label);
    node.type = 'button';
    node.addEventListener('click', async () => {
      if (node.disabled) return;
      node.disabled = true;
      try {
        await action();
      } catch (error) {
        if (status) setStatus(status, error instanceof Error ? error.message : String(error), true);
      } finally {
        if (node.isConnected) node.disabled = false;
      }
    });
    return node;
  }

  let logoGradSeq = 0;
  function createXingchiLogo(size = 15): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'agy-xc-logo');
    svg.dataset.testid = 'agy-xingchi-logo';
    const gradId = `agy-xc-logo-grad-${++logoGradSeq}`;
    const defs = document.createElementNS(ns, 'defs');
    const grad = document.createElementNS(ns, 'linearGradient');
    grad.setAttribute('id', gradId);
    grad.setAttribute('x1', '15%');
    grad.setAttribute('y1', '15%');
    grad.setAttribute('x2', '85%');
    grad.setAttribute('y2', '85%');
    for (const [offset, color] of [
      ['0%', '#6ef3b5'],
      ['50%', '#36cff6'],
      ['100%', '#3b82f6'],
    ]) {
      const stop = document.createElementNS(ns, 'stop');
      stop.setAttribute('offset', offset);
      stop.setAttribute('stop-color', color);
      grad.append(stop);
    }
    defs.append(grad);
    svg.append(defs);
    for (const d of [
      'M 75 35 L 64 21 L 36 21 L 21 40 L 57 64',
      'M 25 65 L 36 79 L 64 79 L 79 60 L 43 36',
    ]) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', `url(#${gradId})`);
      path.setAttribute('stroke-width', '9.5');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.append(path);
    }
    return svg;
  }

  function createBeeknoeeLogo(size = 15): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'agy-bee-logo');
    svg.dataset.testid = 'agy-beeknoee-logo';
    const poly = document.createElementNS(ns, 'polygon');
    poly.setAttribute('points', '50,10 85,30 85,70 50,90 15,70 15,30');
    poly.setAttribute('fill', 'none');
    poly.setAttribute('stroke', '#f59e0b');
    poly.setAttribute('stroke-width', '10');
    poly.setAttribute('stroke-linejoin', 'round');
    const dot = document.createElementNS(ns, 'circle');
    dot.setAttribute('cx', '50');
    dot.setAttribute('cy', '50');
    dot.setAttribute('r', '13');
    dot.setAttribute('fill', '#fbbf24');
    svg.append(poly, dot);
    return svg;
  }

  function installStyles(): void {
    if (document.getElementById('agy-xingchi-styles')) return;
    const style = document.createElement('style');
    style.id = 'agy-xingchi-styles';
    style.textContent = `
      #agy-xingchi-section{margin-top:20px;padding:16px;border:1px solid rgba(128,128,128,.28);border-radius:10px}
      #agy-xingchi-section *{box-sizing:border-box}
      .agy-xc-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px}
      .agy-xc-keybar{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
      .agy-xc-input{flex:1;min-width:220px;padding:7px 10px;border-radius:6px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}
      .agy-xc-select{padding:7px 8px;border-radius:6px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;font-size:12px}
      .agy-btn{padding:6px 11px;border-radius:6px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;cursor:pointer;font-size:12px}
      .agy-btn.agy-primary{background:#2563eb;border-color:#2563eb;color:#fff}
      .agy-btn:disabled{opacity:.5;cursor:wait}
      .agy-status{font-size:12px;opacity:.85;margin-top:6px;min-height:16px}
      .agy-status.agy-error{color:#f87171;opacity:1}
      .agy-xc-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 0;border-top:1px solid rgba(128,128,128,.18);flex-wrap:wrap}
      .agy-xc-info{min-width:0;flex:1}
      .agy-xc-title{font-weight:600;font-size:13px}
      .agy-xc-meta{font-size:11px;opacity:.7}
      .agy-xc-actions{display:flex;gap:6px;flex-wrap:wrap}
      .agy-model-search-box{padding:6px 8px;border-bottom:1px solid rgba(128,128,128,.2)}
      .agy-model-search-input{width:100%;padding:5px 8px;border-radius:5px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;font-size:12px}
      .agy-model-no-results{padding:10px;font-size:12px;opacity:.7;text-align:center}
      .agy-xc-group-trigger[hidden],.agy-model-no-results[hidden]{display:none!important}
      .agy-xc-group-trigger{display:flex;align-items:center;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer;outline:none;user-select:none}
      .agy-xc-group-trigger:hover,.agy-xc-group-trigger:focus-visible,.agy-xc-group-trigger[data-open="true"]{background:rgba(128,128,128,.16)}
      .agy-xc-group-slot{width:16px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center}
      .agy-xc-logo,.agy-bee-logo{display:block;flex-shrink:0}
      .agy-xc-subhead{margin-top:12px;padding-top:10px;border-top:1px solid rgba(128,128,128,.22);display:flex;align-items:center;gap:7px;font-size:12px;font-weight:600;opacity:.9}
      .agy-xc-title-row{display:inline-flex;align-items:center;gap:7px}
      .agy-xc-group-name{font-weight:500;flex-shrink:0}
      .agy-xc-group-current{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.65;font-size:12px}
      .agy-xc-group-check{flex-shrink:0;font-size:12px;opacity:.9}
      .agy-xc-group-chevron{flex-shrink:0;opacity:.55;font-size:14px;line-height:1}
      .agy-xc-flyout{position:fixed;z-index:2147483647;min-width:210px;max-width:300px;max-height:min(420px,calc(100vh - 24px));overflow-y:auto;padding:4px;border-radius:10px;border:1px solid rgba(128,128,128,.28);box-shadow:0 10px 30px rgba(0,0,0,.35);display:flex;flex-direction:column;gap:1px}
      .agy-xc-flyout-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer;outline:none;user-select:none}
      .agy-xc-flyout-item:hover,.agy-xc-flyout-item:focus-visible{background:rgba(128,128,128,.16)}
      .agy-xc-flyout-label{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .agy-bee-price{font-size:11px;opacity:.68;flex-shrink:0;white-space:nowrap}
      .agy-bee-price.agy-bee-free{color:#34d399;opacity:1;font-weight:600}
      .agy-xc-effort-bar{display:flex;align-items:center;gap:4px;padding:5px 6px 6px;margin-bottom:3px;border-bottom:1px solid rgba(128,128,128,.22);flex-wrap:wrap}
      .agy-xc-effort-label{font-size:11px;opacity:.65;margin-right:2px}
      .agy-xc-effort-pill{padding:2px 6px;border-radius:5px;border:1px solid rgba(128,128,128,.32);background:transparent;color:inherit;font:inherit;font-size:11px;cursor:pointer;line-height:1.3}
      .agy-xc-effort-pill:hover{background:rgba(128,128,128,.16)}
      .agy-xc-effort-pill[aria-pressed="true"]{background:#2563eb;border-color:#2563eb;color:#fff}
      .agy-xc-trigger-effort{opacity:.72;font-weight:400;white-space:nowrap}
      .agy-xc-error-detail{margin-top:6px;padding:6px 8px;border-radius:6px;border:1px solid rgba(248,113,113,.35);background:rgba(248,113,113,.08);color:#fca5a5;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-word}
    `;
    document.head.append(style);
  }

  function findSettingsMount(): HTMLElement | undefined {
    const headings = Array.from(document.querySelectorAll<HTMLElement>('h1, h2, h3, [role="heading"]'));
    const heading = headings.find((node) => {
      if (!node.textContent || !/\bModels?\s*&\s*Usage\b/i.test(node.textContent)) return false;
      return !!node.closest('#settings, [data-testid="settings-view"], [role="dialog"], main');
    });
    return heading?.parentElement || undefined;
  }

  async function renderModels(): Promise<void> {
    const list = document.getElementById('agy-xingchi-list');
    const summary = document.getElementById('agy-xingchi-summary');
    if (!list || !summary) return;
    const version = ++renderVersion;
    const models = await storageAPI.getCustomModels();
    if (version !== renderVersion || !list.isConnected) return;

    list.replaceChildren();
      summary.textContent = models.length
        ? `${models.length} custom model${models.length === 1 ? '' : 's'} active`
        : 'Paste your XingchiAPI or Beeknoee key and sync models.';

    const beeSort = (a: CustomModelEntry, b: CustomModelEntry): number => {
      const aFree = a.isFree ?? (a.externalModelName || a.name).toLowerCase().endsWith(':free');
      const bFree = b.isFree ?? (b.externalModelName || b.name).toLowerCase().endsWith(':free');
      if (aFree !== bFree) return aFree ? -1 : 1;
      const aPrice = typeof a.sortPrice === 'number' && Number.isFinite(a.sortPrice) ? a.sortPrice : Number.POSITIVE_INFINITY;
      const bPrice = typeof b.sortPrice === 'number' && Number.isFinite(b.sortPrice) ? b.sortPrice : Number.POSITIVE_INFINITY;
      if (aPrice !== bPrice) return aPrice - bPrice;
      return (a.externalModelName || a.name).localeCompare(b.externalModelName || b.name);
    };
    const sortedModels = [
      ...models.filter((m) => m.provider !== 'beeknoee'),
      ...models.filter((m) => m.provider === 'beeknoee').sort(beeSort),
    ];

    for (const model of sortedModels) {
      const row = element('div', 'agy-xc-row');
      row.dataset.modelName = model.name;
      const info = element('div', 'agy-xc-info');
      info.append(
        element('div', 'agy-xc-title', model.displayName || model.externalModelName || model.name),
        element(
          'div',
          'agy-xc-meta',
          `${model.externalModelName} · ${model.apiFormat || 'openai'}${model.priceLabel ? ` · ${model.priceLabel}` : ''}${model.enabled === false ? ' · Disabled' : ''}`,
        ),
      );
      const rowStatus = statusNode();
      info.append(rowStatus);

      const actions = element('div', 'agy-xc-actions');
      const rowEffort = element('select', 'agy-xc-select');
      rowEffort.setAttribute('aria-label', `Reasoning effort for ${model.externalModelName}`);
      for (const val of ['none', 'low', 'medium', 'high', 'xhigh']) {
        const opt = element('option', '', `effort: ${val}`);
        opt.value = val;
        if ((model.reasoningEffort || 'high') === val) opt.selected = true;
        rowEffort.append(opt);
      }
      rowEffort.addEventListener('change', async () => {
        rowEffort.disabled = true;
        try {
          const res = await storageAPI.setXingchiEffort({ effort: rowEffort.value, name: model.name });
          if (!res?.success) throw new Error(res?.error || 'Could not update effort.');
          effortVersion++;
          currentEffort = rowEffort.value;
          effortLoaded = true;
          customModelsCache.ts = 0;
          syncTriggerEffortBadge();
          setStatus(rowStatus, `Reasoning effort set to ${rowEffort.value}.`);
        } catch (error) {
          setStatus(rowStatus, error instanceof Error ? error.message : String(error), true);
        } finally {
          if (rowEffort.isConnected) rowEffort.disabled = false;
        }
      });
      actions.append(
        rowEffort,
        actionButton(
          model.enabled === false ? 'Enable' : 'Disable',
          async () => {
            const res = await storageAPI.saveCustomModel({ ...model, enabled: model.enabled === false });
            if (!res?.success) throw new Error(res?.error || 'Could not update model.');
            customModelsCache.ts = 0;
            await renderModels();
          },
          rowStatus,
        ),
        actionButton(
          'Test',
          async () => {
            setStatus(rowStatus, 'Testing connection…');
            const res = await storageAPI.testModelConnection({ name: model.name, externalModelName: model.externalModelName });
            if (!res?.success) throw new Error(res?.error || 'Connection test failed.');
            setStatus(rowStatus, res.message || 'Connection verified.');
          },
          rowStatus,
        ),
        actionButton(
          'Test generation',
          async () => {
            setStatus(rowStatus, 'Running short generation test…');
            const res = await storageAPI.testModelGeneration({ name: model.name, externalModelName: model.externalModelName });
            if (!res?.success) throw new Error(res?.error || 'Generation test failed.');
            setStatus(rowStatus, res.message || 'Generation succeeded.');
          },
          rowStatus,
        ),
        ...(model.provider === 'xingchi'
          ? [
              actionButton(
                'Get quota',
                async () => {
                  setStatus(rowStatus, 'Fetching budget…');
                  const res = await storageAPI.getModelQuota(model.name);
                  if (!res?.success) throw new Error(res?.error || 'Budget unavailable.');
                  if (!res.quota) throw new Error('No budget returned.');
                  setStatus(rowStatus, formatBudgetSummary(res.quota));
                },
                rowStatus,
              ),
            ]
          : []),
        actionButton(
          'Delete',
          async () => {
            const res = await storageAPI.deleteCustomModel(model.name);
            if (!res?.success) throw new Error(res?.error || 'Could not delete model.');
            customModelsCache.ts = 0;
            await renderModels();
          },
          rowStatus,
        ),
      );
      row.append(info, actions);
      list.append(row);
    }
  }

  function injectXingchiSection(): void {
    const existing = document.getElementById('agy-xingchi-section');
    const mount = findSettingsMount();
    if (!mount) {
      existing?.remove();
      return;
    }
    if (existing) return;
    installStyles();

    const section = element('section');
    section.id = 'agy-xingchi-section';
    const status = statusNode();

    const head = element('div', 'agy-xc-head');
    const titleBox = element('div');
    const titleRow = element('div', 'agy-xc-title-row');
    titleRow.append(createXingchiLogo(18), element('strong', '', 'XingchiAPI (agy-xingchi)'));
    titleBox.append(titleRow);
    const summary = element('div', 'agy-xc-meta');
    summary.id = 'agy-xingchi-summary';
    titleBox.append(summary);

    const quotaBtn = actionButton(
      'Refresh quota',
      async () => {
        setStatus(status, 'Fetching Xingchi budget…');
        const res = await storageAPI.getModelQuota();
        if (!res?.success) throw new Error(res?.error || 'Budget unavailable.');
        if (!res.quota) throw new Error('No budget returned.');
        setStatus(status, formatBudgetSummary(res.quota));
      },
      status,
    );
    head.append(titleBox, quotaBtn);

    const keyBar = element('div', 'agy-xc-keybar');
    const keyInput = element('input', 'agy-xc-input');
    keyInput.id = 'agy-xingchi-key';
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.placeholder = 'Enter XingchiAPI key (sk-...)';
    keyInput.setAttribute('aria-label', 'XingchiAPI Key');

    const syncBtn = actionButton(
      'Save & Sync Models',
      async () => {
        const key = keyInput.value.trim();
        setStatus(status, 'Syncing Xingchi models…');
        const res = await storageAPI.syncXingchi(key ? { apiKey: key } : {});
        if (!res?.success) throw new Error(res?.error || 'Sync failed.');
        if (key) {
          keyInput.value = '';
          keyInput.placeholder = 'API key saved (enter new key to rotate)';
        }
        customModelsCache.ts = 0;
        const msg = `Synced ${res.count || 0} model(s).${res.quota ? ' ' + formatBudgetSummary(res.quota) : ''}`;
        setStatus(status, msg);
        await renderModels();
      },
      status,
      true,
    );
    keyBar.append(keyInput, syncBtn);

    const addBar = element('div', 'agy-xc-keybar');
    const modelInput = element('input', 'agy-xc-input');
    modelInput.id = 'agy-xingchi-model-id';
    modelInput.type = 'text';
    modelInput.placeholder = 'Add model ID (e.g. gpt-6.3-astra, gpt-6.1-sol)';
    modelInput.setAttribute('aria-label', 'Model ID');

    const formatSelect = element('select', 'agy-xc-select');
    formatSelect.id = 'agy-xingchi-format';
    formatSelect.setAttribute('aria-label', 'API Format');
    for (const [val, label] of [
      ['responses', 'Responses'],
      ['anthropic', 'Anthropic'],
      ['openai', 'OpenAI Chat'],
    ]) {
      const opt = element('option', '', label);
      opt.value = val;
      formatSelect.append(opt);
    }

    const effortSelect = element('select', 'agy-xc-select');
    effortSelect.id = 'agy-xingchi-effort';
    effortSelect.setAttribute('aria-label', 'Reasoning Effort');
    for (const val of ['high', 'xhigh', 'medium', 'low', 'none']) {
      const opt = element('option', '', `effort: ${val}`);
      opt.value = val;
      effortSelect.append(opt);
    }

    const addBtn = actionButton(
      'Add model',
      async () => {
        const modelId = modelInput.value.trim();
        if (!modelId) throw new Error('Enter a model ID');
        const key = keyInput.value.trim();
        setStatus(status, `Adding ${modelId}…`);
        const res = await storageAPI.addXingchiModel({
          modelId,
          apiFormat: formatSelect.value,
          reasoningEffort: effortSelect.value,
          ...(key ? { apiKey: key } : {}),
        });
        if (!res?.success) throw new Error(res?.error || 'Could not add model.');
        modelInput.value = '';
        customModelsCache.ts = 0;
        setStatus(status, `Added ${modelId}.`);
        await renderModels();
      },
      status,
    );
    addBar.append(modelInput, formatSelect, effortSelect, addBtn);

    const beeHeader = element('div', 'agy-xc-subhead');
    beeHeader.append(createBeeknoeeLogo(15), element('span', '', 'Beeknoee'));

    const beeKeyBar = element('div', 'agy-xc-keybar');
    const beeKeyInput = element('input', 'agy-xc-input');
    beeKeyInput.id = 'agy-beeknoee-key';
    beeKeyInput.type = 'password';
    beeKeyInput.autocomplete = 'off';
    beeKeyInput.placeholder = 'Enter Beeknoee key (sk-bee-...)';
    beeKeyInput.setAttribute('aria-label', 'Beeknoee API Key');

    const beeSyncBtn = actionButton(
      'Sync Beeknoee',
      async () => {
        const key = beeKeyInput.value.trim();
        setStatus(status, 'Syncing Beeknoee models…');
        const res = await storageAPI.syncBeeknoee(key ? { apiKey: key } : {});
        if (!res?.success) throw new Error(res?.error || 'Sync failed.');
        if (key) {
          beeKeyInput.value = '';
          beeKeyInput.placeholder = 'Beeknoee key saved (enter new key to rotate)';
        }
        customModelsCache.ts = 0;
        setStatus(status, `Synced ${res.count || 0} Beeknoee model(s).`);
        await renderModels();
      },
      status,
    );
    beeKeyBar.append(beeKeyInput, beeSyncBtn);

    const beeAddBar = element('div', 'agy-xc-keybar');
    const beeModelInput = element('input', 'agy-xc-input');
    beeModelInput.id = 'agy-beeknoee-model-id';
    beeModelInput.type = 'text';
    beeModelInput.placeholder = 'Add Beeknoee model ID (e.g. bee-tok/deepseek-v4.1-flash-1214)';
    beeModelInput.setAttribute('aria-label', 'Beeknoee Model ID');

    const beeFormatSelect = element('select', 'agy-xc-select');
    beeFormatSelect.id = 'agy-beeknoee-format';
    beeFormatSelect.setAttribute('aria-label', 'Beeknoee API Format');
    for (const [val, label] of [
      ['openai', 'OpenAI Chat'],
      ['responses', 'Responses'],
      ['anthropic', 'Anthropic'],
    ]) {
      const opt = element('option', '', label);
      opt.value = val;
      beeFormatSelect.append(opt);
    }

    const beeEffortSelect = element('select', 'agy-xc-select');
    beeEffortSelect.id = 'agy-beeknoee-effort';
    beeEffortSelect.setAttribute('aria-label', 'Beeknoee Reasoning Effort');
    for (const val of ['high', 'xhigh', 'medium', 'low', 'none']) {
      const opt = element('option', '', `effort: ${val}`);
      opt.value = val;
      beeEffortSelect.append(opt);
    }

    const beeAddBtn = actionButton(
      'Add Beeknoee',
      async () => {
        const modelId = beeModelInput.value.trim();
        if (!modelId) throw new Error('Enter a model ID');
        const key = beeKeyInput.value.trim();
        setStatus(status, `Adding ${modelId}…`);
        const res = await storageAPI.addBeeknoeeModel({
          modelId,
          apiFormat: beeFormatSelect.value,
          reasoningEffort: beeEffortSelect.value,
          ...(key ? { apiKey: key } : {}),
        });
        if (!res?.success) throw new Error(res?.error || 'Could not add model.');
        beeModelInput.value = '';
        customModelsCache.ts = 0;
        setStatus(status, `Added ${modelId}.`);
        await renderModels();
      },
      status,
    );
    beeAddBar.append(beeModelInput, beeFormatSelect, beeEffortSelect, beeAddBtn);

    const list = element('div');
    list.id = 'agy-xingchi-list';
    section.append(head, keyBar, addBar, beeHeader, beeKeyBar, beeAddBar, status, list);
    mount.append(section);
    void renderModels();
  }

  const getTriggerBaseLabel = (btn: HTMLElement | null): string => {
    if (!btn) return '';
    const attr = btn.getAttribute('data-model-label');
    if (attr) return attr.replace(/\s+/g, ' ').trim();
    const clone = btn.querySelector('[data-agy-effort-badge]') ? (btn.cloneNode(true) as HTMLElement) : btn;
    if (clone !== btn) {
      for (const badge of Array.from(clone.querySelectorAll('[data-agy-effort-badge]'))) badge.remove();
    }
    return (clone.textContent || '').replace(/[▾▲▼◂▸◀▶⌄]/g, '').replace(/\s+/g, ' ').trim();
  };

  const syncEffortPillsInDom = (): void => {
    for (const pill of Array.from(document.querySelectorAll<HTMLButtonElement>('.agy-xc-effort-pill'))) {
      pill.setAttribute('aria-pressed', pill.dataset.effort === currentEffort ? 'true' : 'false');
    }
  };

  const refreshEffortState = async (): Promise<void> => {
    if (effortLoading) return;
    effortLoading = true;
    const version = ++effortVersion;
    try {
      const models = await storageAPI.getCustomModels();
      if (version !== effortVersion) return;
      customModelsCache.models = models.filter((m) => m.enabled !== false);
      customModelsCache.ts = Date.now();
      const triggerBtn = document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]');
      const activeLabel = getTriggerBaseLabel(triggerBtn).toLowerCase();
      const matched =
        models.find((m) => (m.displayName || '').toLowerCase() === activeLabel) ||
        models.find((m) => (m.provider === 'xingchi' || m.provider === 'beeknoee') && m.enabled !== false);
      if (matched?.reasoningEffort) currentEffort = matched.reasoningEffort;
      effortLoaded = true;
      syncEffortPillsInDom();
      syncTriggerEffortBadge();
      if (pickerSearch) pickerSearch.update();
    } catch {
      /* ignore */
    } finally {
      effortLoading = false;
    }
  };

  function syncTriggerEffortBadge(): void {
    const triggers = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="model-selector-trigger"], button[aria-label*="Select model" i], button[aria-label*="Choose model" i], button[aria-label*="Switch model" i]',
      ),
    );
    let sawCustomProvider = false;
    for (const btn of triggers) {
      const baseLabel = getTriggerBaseLabel(btn);
      const isXingchi = /^xingchi\s*·\s*.+$/i.test(baseLabel);
      const isBeeknoee = /^beeknoee\s*·\s*.+$/i.test(baseLabel);
      const existing = btn.querySelector<HTMLElement>('[data-agy-effort-badge]');
      const xcLogo = btn.querySelector(':scope > svg.agy-xc-logo');
      const beeLogo = btn.querySelector(':scope > svg.agy-bee-logo');
      if (!isXingchi && !isBeeknoee) {
        xcLogo?.remove();
        beeLogo?.remove();
        existing?.remove();
        continue;
      }
      sawCustomProvider = true;
      if (isXingchi) {
        beeLogo?.remove();
        if (!xcLogo) btn.prepend(createXingchiLogo(16));
      } else {
        xcLogo?.remove();
        if (!beeLogo) btn.prepend(createBeeknoeeLogo(16));
      }
      installStyles();
      const badgeText = ` · ${currentEffort}`;
      if (existing) {
        if (existing.textContent !== badgeText) existing.textContent = badgeText;
        continue;
      }
      const badge = element('span', 'agy-xc-trigger-effort', badgeText);
      badge.dataset.agyEffortBadge = '';
      const children = Array.from(btn.children).filter(
        (child) => !child.matches('.agy-xc-logo') && !child.matches('.agy-bee-logo'),
      );
      const trailingIcon = [...children]
        .reverse()
        .find((child) => child.tagName.toLowerCase() === 'svg' || (child.querySelector('svg') && !(child.textContent || '').trim()));
      if (trailingIcon) trailingIcon.before(badge);
      else btn.append(badge);
    }
    if (sawCustomProvider && !effortLoaded && !effortLoading) {
      void refreshEffortState();
    }
  }

  let pickerSearch: { menu: HTMLElement; update: () => void; cleanup: () => void } | undefined;
  function pickerVisible(menu: HTMLElement): boolean {
    if (!menu.isConnected) return false;
    for (let node: HTMLElement | null = menu; node; node = node.parentElement) {
      if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.getAttribute('data-state') === 'closed') {
        return false;
      }
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }

  function checkModelPickerSearch(): void {
    if (pickerSearch) {
      if (pickerVisible(pickerSearch.menu)) {
        pickerSearch.update();
        return;
      }
      pickerSearch.cleanup();
      pickerSearch = undefined;
    }
    const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]'));
    const menu = menus.find((candidate) => {
      if (
        !pickerVisible(candidate) ||
        candidate.closest('#agy-xingchi-section') ||
        candidate.parentElement?.closest('[role="menu"], [role="listbox"]') ||
        candidate.matches('[data-radix-menu-sub-content], [data-radix-dropdown-menu-sub-content]')
      ) {
        return false;
      }
      const leaves = Array.from(candidate.querySelectorAll<HTMLElement>('*')).filter((node) => !node.children.length);
      const labels = leaves.map((node) => node.textContent?.trim() || '').filter(Boolean);
      return labels.slice(0, 2).includes('Model') && labels.some((label) => /^View\s+Usage$/i.test(label));
    });
    if (!menu) return;
    installStyles();
    const existingInput = menu.querySelector<HTMLInputElement>('input');
    const box = existingInput ? undefined : element('div', 'agy-model-search-box');
    const input = existingInput || element('input', 'agy-model-search-input');
    if (!existingInput && box) {
      input.type = 'search';
      input.placeholder = 'Search models…';
      input.setAttribute('aria-label', 'Search models');
      box.append(input);
    }
    const empty = element('div', 'agy-model-no-results', 'No matching models');
    empty.hidden = true;
    if (box) {
      const header = Array.from(menu.querySelectorAll<HTMLElement>('*')).find(
        (node) => !node.children.length && node.textContent?.trim() === 'Model',
      );
      (header || menu).insertAdjacentElement(header ? 'afterend' : 'afterbegin', box);
      box.after(empty);
    } else {
      menu.append(empty);
    }

    const displays = new Map<HTMLElement, { value: string; priority: string }>();
    const items = () =>
      Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"], [role="option"], button'))
        .filter(
          (node) =>
            !node.parentElement?.closest('[role="menuitem"], [role="menuitemradio"], [role="option"]') &&
            !node.closest('.agy-model-search-box') &&
            !node.classList.contains('agy-xc-group-trigger') &&
            !/^View\s+Usage/i.test(node.textContent?.trim() || ''),
        );
    const hideNode = (node: HTMLElement) => {
      if (displays.has(node)) return;
      displays.set(node, {
        value: node.style.getPropertyValue('display'),
        priority: node.style.getPropertyPriority('display'),
      });
      node.style.setProperty('display', 'none', 'important');
    };
    const restore = (node: HTMLElement) => {
      const old = displays.get(node);
      if (!old) return;
      if (old.value) node.style.setProperty('display', old.value, old.priority);
      else node.style.removeProperty('display');
      displays.delete(node);
    };

    const getActiveModelLabel = (): string => {
      const btn = document.querySelector<HTMLElement>('[data-testid="model-selector-trigger"]');
      return getTriggerBaseLabel(btn);
    };
    const isItemSelected = (node: HTMLElement, fullLabel: string, activeLabel: string): boolean => {
      if (
        node.getAttribute('aria-checked') === 'true' ||
        node.getAttribute('aria-selected') === 'true' ||
        node.getAttribute('data-selected') === 'true' ||
        node.getAttribute('data-checked') === 'true'
      ) {
        return true;
      }
      return Boolean(activeLabel && activeLabel.toLowerCase() === fullLabel.toLowerCase());
    };

    type GroupEntry = { node: HTMLElement; fullLabel: string; shortLabel: string; selected: boolean };
    const eStop = (e: Event) => e.stopPropagation();

    let update = () => {};
    function createProviderGroup(cfg: {
      provider: 'xingchi' | 'beeknoee';
      label: string;
      prefixRe: RegExp;
      testIdPrefix: string;
      createLogo: (size?: number) => SVGSVGElement;
    }) {
      let currentEntries: GroupEntry[] = [];
      const trigger = element('button', 'agy-xc-group-trigger');
      trigger.type = 'button';
      trigger.hidden = true;
      trigger.setAttribute('role', 'menuitem');
      trigger.setAttribute('aria-haspopup', 'menu');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.dataset.testid = `${cfg.testIdPrefix}-group-trigger`;
      const slotSpan = element('span', 'agy-xc-group-slot');
      slotSpan.append(cfg.createLogo(15));
      const nameSpan = element('span', 'agy-xc-group-name', cfg.label);
      const currentSpan = element('span', 'agy-xc-group-current');
      const checkSpan = element('span', 'agy-xc-group-check', '✓');
      checkSpan.hidden = true;
      const chevronSpan = element('span', 'agy-xc-group-chevron', '›');
      trigger.append(slotSpan, nameSpan, currentSpan, checkSpan, chevronSpan);

      let flyout: HTMLElement | undefined;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      const clearCloseTimer = () => {
        if (closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = undefined;
        }
      };
      const closeFlyout = () => {
        clearCloseTimer();
        if (flyout) {
          flyout.remove();
          flyout = undefined;
        }
        trigger.setAttribute('aria-expanded', 'false');
        delete trigger.dataset.open;
      };
      const scheduleClose = () => {
        clearCloseTimer();
        closeTimer = setTimeout(closeFlyout, 180);
      };
      const positionFlyout = (panel: HTMLElement) => {
        const menuRect = menu.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        let left = menuRect.right + 6;
        if (panelRect.width > 0 && left + panelRect.width > vw - 8) {
          left = Math.max(8, menuRect.left - panelRect.width - 6);
        }
        const maxTop = Math.max(8, vh - (panelRect.height || 240) - 8);
        const top = Math.min(Math.max(8, triggerRect.top - 4), maxTop);
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
      };
      const renderFlyoutItems = (panel: HTMLElement) => {
        panel.replaceChildren();
        const effortBar = element('div', 'agy-xc-effort-bar');
        effortBar.dataset.testid = `${cfg.testIdPrefix}-effort-bar`;
        effortBar.append(element('span', 'agy-xc-effort-label', 'Effort:'));
        for (const val of ['none', 'low', 'medium', 'high', 'xhigh']) {
          const pill = element('button', 'agy-xc-effort-pill', val);
          pill.type = 'button';
          pill.dataset.effort = val;
          pill.setAttribute('aria-pressed', currentEffort === val ? 'true' : 'false');
          pill.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          pill.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          pill.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const previousEffort = currentEffort;
            effortVersion++;
            currentEffort = val;
            effortLoaded = true;
            syncEffortPillsInDom();
            syncTriggerEffortBadge();
            update();
            try {
              const payload =
                cfg.provider === 'xingchi' ? { effort: val } : { effort: val, provider: cfg.provider };
              const res = await storageAPI.setXingchiEffort(payload);
              if (!res?.success) throw new Error(res?.error || 'Failed to update effort');
              customModelsCache.ts = 0;
            } catch {
              effortVersion++;
              currentEffort = previousEffort;
              syncEffortPillsInDom();
              syncTriggerEffortBadge();
              update();
            }
          });
          effortBar.append(pill);
        }
        panel.append(effortBar);
        const beeMetaByLabel =
          cfg.provider === 'beeknoee'
            ? new Map(
                customModelsCache.models
                  .filter((m) => m.provider === 'beeknoee')
                  .map((m) => [(m.displayName || m.externalModelName || m.name).toLowerCase(), m]),
              )
            : undefined;
        const orderedEntries =
          cfg.provider === 'beeknoee'
            ? [...currentEntries].sort((a, b) => {
                const ma = beeMetaByLabel?.get(a.fullLabel.toLowerCase());
                const mb = beeMetaByLabel?.get(b.fullLabel.toLowerCase());
                const fa = ma?.isFree ?? a.shortLabel.toLowerCase().endsWith(':free');
                const fb = mb?.isFree ?? b.shortLabel.toLowerCase().endsWith(':free');
                if (fa !== fb) return fa ? -1 : 1;
                const pa =
                  typeof ma?.sortPrice === 'number' && Number.isFinite(ma.sortPrice)
                    ? ma.sortPrice
                    : Number.POSITIVE_INFINITY;
                const pb =
                  typeof mb?.sortPrice === 'number' && Number.isFinite(mb.sortPrice)
                    ? mb.sortPrice
                    : Number.POSITIVE_INFINITY;
                if (pa !== pb) return pa - pb;
                return a.shortLabel.localeCompare(b.shortLabel);
              })
            : currentEntries;
        for (const entry of orderedEntries) {
          const item = element('button', 'agy-xc-flyout-item');
          item.type = 'button';
          item.setAttribute('role', 'menuitem');
          item.dataset.modelLabel = entry.fullLabel;
          item.setAttribute('aria-checked', entry.selected ? 'true' : 'false');
          const labelSpan = element('span', 'agy-xc-flyout-label', entry.shortLabel);
          item.append(labelSpan);
          const meta = beeMetaByLabel?.get(entry.fullLabel.toLowerCase());
          if (meta?.priceLabel) {
            const priceSpan = element('span', `agy-bee-price${meta.isFree ? ' agy-bee-free' : ''}`, meta.priceLabel);
            item.append(priceSpan);
          }
          if (entry.selected) item.append(element('span', 'agy-xc-group-check', '✓'));
          item.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          item.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          item.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeFlyout();
            restore(entry.node);
            entry.node.click();
          });
          panel.append(item);
        }
      };
      const openFlyout = (focusItem = false) => {
        clearCloseTimer();
        if (trigger.hidden || currentEntries.length < 1) return;
        for (const other of groups) {
          if (other.trigger !== trigger) other.closeFlyout();
        }
        if (!flyout) {
          flyout = element('div', 'agy-xc-flyout');
          flyout.setAttribute('role', 'menu');
          flyout.dataset.testid = `${cfg.testIdPrefix}-flyout`;
          const menuStyle = window.getComputedStyle(menu);
          const bg = menuStyle.backgroundColor;
          flyout.style.backgroundColor = !bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)' ? '#1f1f1f' : bg;
          flyout.style.color = menuStyle.color || '#e5e5e5';
          if (menuStyle.borderColor) flyout.style.borderColor = menuStyle.borderColor;
          if (menuStyle.borderRadius) flyout.style.borderRadius = menuStyle.borderRadius;
          if (menuStyle.boxShadow && menuStyle.boxShadow !== 'none') flyout.style.boxShadow = menuStyle.boxShadow;
          if (menuStyle.fontFamily) flyout.style.fontFamily = menuStyle.fontFamily;
          flyout.addEventListener('mouseenter', clearCloseTimer);
          flyout.addEventListener('mouseleave', scheduleClose);
          flyout.addEventListener('pointerdown', (e) => e.stopPropagation());
          flyout.addEventListener('mousedown', (e) => e.stopPropagation());
          flyout.addEventListener('keydown', (event) => {
            const btns = Array.from(flyout?.querySelectorAll<HTMLButtonElement>('.agy-xc-flyout-item') || []);
            const idx = btns.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              event.stopPropagation();
              btns[(idx + 1) % Math.max(1, btns.length)]?.focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              eStop(event);
              btns[(idx - 1 + btns.length) % Math.max(1, btns.length)]?.focus();
            } else if (event.key === 'ArrowLeft' || event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              closeFlyout();
              trigger.focus();
            }
          });
          document.body.append(flyout);
        }
        renderFlyoutItems(flyout);
        positionFlyout(flyout);
        void refreshEffortState();
        trigger.setAttribute('aria-expanded', 'true');
        trigger.dataset.open = 'true';
        if (focusItem) {
          const targetBtn =
            flyout.querySelector<HTMLButtonElement>('.agy-xc-flyout-item[aria-checked="true"]') ||
            flyout.querySelector<HTMLButtonElement>('.agy-xc-flyout-item');
          targetBtn?.focus();
        }
      };

      trigger.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      trigger.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      trigger.addEventListener('mouseenter', () => openFlyout(false));
      trigger.addEventListener('mouseleave', scheduleClose);
      trigger.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (flyout) closeFlyout();
        else openFlyout(false);
      });
      trigger.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          openFlyout(true);
        }
      });

      return {
        trigger,
        parseLabel: (node: HTMLElement): { fullLabel: string; shortLabel: string } | null => {
          const fullLabel = (node.getAttribute('data-model-label') || node.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
          const match = cfg.prefixRe.exec(fullLabel);
          return match ? { fullLabel, shortLabel: match[1].trim() } : null;
        },
        setEntries: (entries: GroupEntry[]) => {
          currentEntries = entries;
        },
        getEntries: () => currentEntries,
        showGrouped: () => {
          for (const entry of currentEntries) hideNode(entry.node);
          if (trigger.parentElement !== menu && currentEntries[0]?.node.parentElement) {
            currentEntries[0].node.insertAdjacentElement('beforebegin', trigger);
          }
          const activeEntry = currentEntries.find((entry) => entry.selected);
          currentSpan.textContent = activeEntry
            ? `${activeEntry.shortLabel} · ${currentEffort}`
            : currentEntries.length === 1
              ? `${currentEntries[0].shortLabel} · ${currentEffort}`
              : `${currentEntries.length} models · ${currentEffort}`;
          checkSpan.hidden = !activeEntry;
          trigger.hidden = false;
          if (flyout) {
            renderFlyoutItems(flyout);
            positionFlyout(flyout);
          }
        },
        hideTrigger: () => {
          closeFlyout();
          trigger.hidden = true;
        },
        closeFlyout,
      };
    }

    const groups = [
      createProviderGroup({
        provider: 'xingchi',
        label: 'Xingchi',
        prefixRe: /^xingchi\s*·\s*(.+)$/i,
        testIdPrefix: 'agy-xingchi',
        createLogo: createXingchiLogo,
      }),
      createProviderGroup({
        provider: 'beeknoee',
        label: 'Beeknoee',
        prefixRe: /^beeknoee\s*·\s*(.+)$/i,
        testIdPrefix: 'agy-beeknoee',
        createLogo: createBeeknoeeLogo,
      }),
    ];

    const onMenuMouseOver = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest('.agy-xc-group-trigger')) return;
      if (target.closest('[role="menuitem"], [role="menuitemradio"], [role="option"]')) {
        for (const group of groups) group.closeFlyout();
      }
    };
    menu.addEventListener('mouseover', onMenuMouseOver);

    update = () => {
      const query = input.value.trim().toLowerCase();
      const allItems = items();
      const activeLabel = getActiveModelLabel();
      const perGroup = groups.map(() => [] as GroupEntry[]);
      for (const node of allItems) {
        for (let i = 0; i < groups.length; i++) {
          const parsed = groups[i].parseLabel(node);
          if (parsed) {
            perGroup[i].push({ node, ...parsed, selected: isItemSelected(node, parsed.fullLabel, activeLabel) });
            break;
          }
        }
      }
      for (let i = 0; i < groups.length; i++) groups[i].setEntries(perGroup[i]);

      if (!query && perGroup.some((entries) => entries.length >= 1)) {
        const groupedNodes = new Set<HTMLElement>();
        for (let i = 0; i < groups.length; i++) {
          if (perGroup[i].length >= 1) {
            for (const entry of perGroup[i]) groupedNodes.add(entry.node);
            groups[i].showGrouped();
          } else {
            groups[i].hideTrigger();
          }
        }
        let matches = 0;
        for (const node of allItems) {
          if (groupedNodes.has(node)) continue;
          if (displays.has(node)) restore(node);
          if (pickerVisible(node)) matches++;
        }
        empty.hidden = matches > 0 || groupedNodes.size > 0;
        return;
      }

      for (const group of groups) group.hideTrigger();
      let matches = 0;
      for (const node of allItems) {
        const matched = !query || (node.textContent || '').toLowerCase().includes(query);
        if (matched) {
          if (displays.has(node)) restore(node);
          if (pickerVisible(node)) matches++;
        } else {
          hideNode(node);
        }
      }
      const hidden = !query || matches > 0;
      if (empty.hidden !== hidden) empty.hidden = hidden;
    };
    if (box) {
      for (const evt of ['pointerdown', 'mousedown', 'click']) box.addEventListener(evt, (e) => e.stopPropagation());
    }
    const onInput = () => update();
    const onInputKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !input.value) return;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        input.value = '';
        update();
      } else if (event.key === 'Enter' || event.key === 'ArrowDown') {
        event.preventDefault();
        const first = items().find(
          (node) => pickerVisible(node) && node.getAttribute('aria-disabled') !== 'true' && !(node as HTMLButtonElement).disabled,
        );
        if (event.key === 'Enter') first?.click();
        else first?.focus();
      }
    };
    input.addEventListener('input', onInput);
    input.addEventListener('keydown', onInputKeydown);
    update();
    pickerSearch = {
      menu,
      update,
      cleanup: () => {
        for (const group of groups) {
          group.closeFlyout();
          group.trigger.remove();
        }
        menu.removeEventListener('mouseover', onMenuMouseOver);
        input.removeEventListener('input', onInput);
        input.removeEventListener('keydown', onInputKeydown);
        for (const node of Array.from(displays.keys())) restore(node);
        box?.remove();
        empty.remove();
      },
    };
    if (box) {
      setTimeout(() => {
        if (box.isConnected && pickerVisible(menu)) input.focus();
      }, 0);
    }
  }

  let errorCheckInFlight = false;
  function annotateAgentErrors(): void {
    if (errorCheckInFlight) return;
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('div, section, article')).filter((node) => {
      if (node.dataset.agyErrorAnnotated || node.querySelector('[data-testid="agy-xingchi-error-detail"]')) return false;
      const text = node.textContent || '';
      if (!text.includes('Agent execution terminated due to error.') || !text.includes('Error ID:')) return false;
      return !Array.from(node.children).some(
        (child) =>
          (child.textContent || '').includes('Agent execution terminated due to error.') &&
          (child.textContent || '').includes('Error ID:'),
      );
    });
    const target = candidates[candidates.length - 1];
    if (!target) return;
    errorCheckInFlight = true;
    void storageAPI
      .getLastProxyError()
      .then((res) => {
        const err = res?.error;
        if (!err || !target.isConnected || target.dataset.agyErrorAnnotated) return;
        if (Date.now() - err.timestamp > 120_000) return;
        installStyles();
        target.dataset.agyErrorAnnotated = '1';
        const providerLabel = err.displayName?.startsWith('Beeknoee') ? 'Beeknoee' : 'Xingchi';
        const detail = element(
          'div',
          'agy-xc-error-detail',
          `[${providerLabel} · ${err.model} · HTTP ${err.status}] ${err.message}`,
        );
        detail.dataset.testid = 'agy-xingchi-error-detail';
        target.append(detail);
      })
      .catch(() => {
        /* ignore */
      })
      .finally(() => {
        errorCheckInFlight = false;
      });
  }

  injectXingchiSection();
  if (document.body) {
    syncTriggerEffortBadge();
    checkModelPickerSearch();
    annotateAgentErrors();
    let pending: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = undefined;
        injectXingchiSection();
        syncTriggerEffortBadge();
        checkModelPickerSearch();
        annotateAgentErrors();
      }, 150);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['hidden', 'aria-hidden', 'class', 'style', 'data-state', 'data-model-label'],
    });
    window.addEventListener(
      'pagehide',
      () => {
        observer.disconnect();
        if (pending) clearTimeout(pending);
      },
      { once: true },
    );
  }
});

// Model injection fallback via renderer fetch interception
const customModelsCache: { models: CustomModelEntry[]; ts: number } = { models: [], ts: 0 };

function isSafeToIntercept(url: string): boolean {
  if (url.includes('exa.language_server_pb.')) return false;
  if (url.includes('/LanguageServerService/')) return false;
  return true;
}

function injectMissingCustomModels(parsed: Record<string, unknown>, customModels: CustomModelEntry[]): boolean {
  const key = ['models', 'availableModels', 'available_models'].find((name) => parsed[name] !== undefined) || 'models';
  const collection = parsed[key];
  if (collection !== undefined && (!collection || typeof collection !== 'object' || Array.isArray(collection))) return false;
  const modelsObj = (collection || {}) as Record<string, Record<string, unknown>>;
  let changed = false;
  for (const model of customModels) {
    if (model.nativePickerAvailable === false || !model.nativeCatalogId || !model.nativeModelId) continue;
    if (Object.prototype.hasOwnProperty.call(modelsObj, model.nativeCatalogId)) continue;
    modelsObj[model.nativeCatalogId] = {
      displayName: model.displayName || model.externalModelName || model.name,
      recommended: true,
      maxTokens: model.nativeContextWindow || 128000,
      maxOutputTokens: model.nativeMaxOutputTokens || 16384,
      supportsImages: model.supportsVision !== false,
      supportsThinking: model.supportsThinking !== false,
      model: model.nativeModelId,
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      ...(model.nativeModelExperiments ? { modelExperiments: model.nativeModelExperiments } : {}),
    };
    changed = true;
  }
  if (changed) parsed[key] = modelsObj;
  return changed;
}

const origFetch = window.fetch?.bind(window);
if (origFetch) {
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await origFetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    if (!url || !isSafeToIntercept(url) || !url.includes('fetchAvailableModels')) return response;
    if (response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return response;
    try {
      const cloned = response.clone();
      const parsed = (await cloned.json()) as Record<string, unknown>;
      if (Date.now() - customModelsCache.ts > 3000) {
        customModelsCache.models = (await storageAPI.getCustomModels()).filter((m) => m.enabled !== false);
        customModelsCache.ts = Date.now();
      }
      if (injectMissingCustomModels(parsed, customModelsCache.models)) {
        const headers = new Headers(response.headers);
        headers.delete('content-length');
        return new Response(JSON.stringify(parsed), {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
    } catch {
      // Leave upstream response intact
    }
    return response;
  };
}
