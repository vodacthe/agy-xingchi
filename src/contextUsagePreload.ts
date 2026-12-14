/** Independent sandbox-safe preload; deployment appends this module beside the settings preload. */
import { ipcRenderer } from 'electron';

window.addEventListener('DOMContentLoaded', () => {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const composerSelector = '[data-testid="agent-input-box"], .no-focus-agent-input, ' +
    '[role="combobox"][contenteditable="true"][aria-label="Message input"]';
  const triggerSelector = '[data-testid="model-selector-trigger"], button[aria-label*="Select model" i], ' +
    'button[aria-label*="Choose model" i], button[aria-label*="Switch model" i]';
  type Usage = {
    conversationId: string;
    source: 'estimated' | 'unavailable';
    currentTokens?: number;
    maxTokens?: number;
    limitSource?: 'configured' | 'public-catalog';
  };
  type ConversationProps = {
    conversationId?: unknown; cascadeId?: unknown; activeConversationId?: unknown; currentConversationId?: unknown;
    conversation?: { id?: unknown }; cascade?: { id?: unknown };
  };
  type ConversationFiber = { memoizedProps?: ConversationProps; return?: ConversationFiber };
  type Target = { trigger: HTMLElement; conversationId?: string; modelName: string; key: string };
  type State = {
    composer: HTMLElement;
    target: Target;
    ring: HTMLButtonElement;
    inFlight: boolean;
    queued: boolean;
    discover: boolean;
    lastRequest: number;
    usage?: Usage;
  };
  const states = new Map<HTMLElement, State>();
  const toolbarParents = new Set<HTMLElement>();
  const style = document.createElement('style');
  style.textContent = '[data-agy-context-toolbar]:has(> [data-agy-context-ring]){display:inline-flex!important;align-items:center;gap:2px;max-width:100%}' +
    '[data-agy-context-toolbar]>[data-testid="model-selector-trigger"]{min-width:0;flex:0 1 auto}';
  document.head.append(style);
  const limits = new Map<string, { maxTokens: number; limitSource: Usage['limitSource']; expires: number }>();
  let stopped = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  type SavedModel = { name: string; displayName?: string; apiUrl?: string; enabled?: boolean };
  let savedModels: SavedModel[] = [];
  let customNames: string[] = [];
  let activeTrigger: HTMLElement | undefined;
  type Budget = { remaining: number; limit?: number; used?: number; unit: string; source: string };
  type BudgetView = { menu: HTMLElement; panel: HTMLElement; model: SavedModel; hidden: Map<HTMLElement, HTMLElement['hidden']> };
  let budgetView: BudgetView | undefined;

  function clearBudgetView(): void {
    if (!budgetView) return;
    for (const [node, hidden] of budgetView.hidden) node.hidden = hidden;
    budgetView.panel.remove();
    budgetView = undefined;
  }
  async function loadBudget(view: BudgetView): Promise<void> {
    view.panel.replaceChildren();
    const heading = document.createElement('strong');
    heading.textContent = `${view.model.displayName || view.model.name} · budget`;
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.textContent = 'Fetching budget…';
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.textContent = 'Refresh budget';
    refresh.disabled = true;
    refresh.style.cssText = 'color:inherit;background:transparent;border:1px solid currentColor;border-radius:4px;padding:3px 8px;margin-top:8px;cursor:pointer';
    refresh.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); void loadBudget(view); });
    view.panel.append(heading, status, refresh);
    try {
      const result = await ipcRenderer.invoke('storage:get-model-quota', view.model.name);
      if (budgetView !== view || !view.panel.isConnected) return;
      if (!result?.success) throw new Error(result?.error || 'Budget unavailable.');
      const quota = result.quota as Budget | undefined;
      if (!quota || !Number.isFinite(quota.remaining) || quota.remaining < 0 || quota.unit !== 'USD')
        throw new Error('No valid USD budget returned.');
      const money = (value: number) => `$${value.toFixed(2)}`;
      status.textContent = `${quota.source === 'balance' ? 'Balance' : 'Budget'} remaining: ${money(quota.remaining)} USD`;
      if (typeof quota.limit === 'number' && Number.isFinite(quota.limit) && quota.limit > 0) {
        const progress = document.createElement('progress');
        progress.max = 1;
        progress.value = Math.max(0, Math.min(1, quota.remaining / quota.limit));
        progress.setAttribute('aria-label', 'Budget remaining');
        progress.style.cssText = 'width:100%;height:6px';
        status.append(document.createElement('br'), progress);
        const detail = document.createElement('div');
        detail.textContent = `${Math.round(progress.value * 100)}% left · ${typeof quota.used === 'number' ? `used ${money(quota.used)} / ` : 'budget '}${money(quota.limit)} USD`;
        status.append(detail);
      }
    } catch (error) {
      if (budgetView !== view || !view.panel.isConnected) return;
      status.textContent = error instanceof Error ? error.message : 'Budget unavailable.';
      refresh.textContent = 'Retry budget';
    } finally { refresh.disabled = false; }
  }
  function updateBudgetView(): void {
    const targets = [...states.values()].map((state) => state.target);
    const target = targets.find((item) => item.trigger === activeTrigger) || (targets.length === 1 ? targets[0] : undefined);
    const matches = target ? savedModels.filter((model) => model.enabled !== false &&
      [model.name, model.displayName].some((label) => label?.toLowerCase() === target.modelName.toLowerCase())) : [];
    const model = matches.length === 1 ? matches[0] : undefined;
    let supported = false;
    try {
      const url = new URL(model?.apiUrl || '');
      supported = url.origin === 'https://api.xingchiapi.com' && !url.username && !url.password;
    } catch { /* Unknown providers retain the native account quota. */ }
    const menus = Array.from(document.querySelectorAll<HTMLElement>('[role="menu"], [role="tooltip"], [role="dialog"]'));
    const menu = supported ? menus.find((node) => visible(node) && node.getAttribute('data-state') !== 'closed' &&
      Array.from(node.querySelectorAll<HTMLElement>('*')).some((leaf) => !leaf.children.length && leaf.textContent?.trim() === 'Usage') &&
      // Do not mount in the parent model list or a settings dialog containing it.
      !node.querySelector('[data-testid="model-selector-trigger"]') &&
      !Array.from(node.querySelectorAll('*')).some((leaf) => !leaf.children.length && /^View\s+Usage$/.test(leaf.textContent?.trim() || ''))) : undefined;
    if (!menu || !model) { clearBudgetView(); return; }
    if (budgetView?.menu === menu && budgetView.model.name === model.name && budgetView.panel.parentElement === menu) {
      for (const child of Array.from(menu.children)) {
        if (!(child instanceof HTMLElement) || child === budgetView.panel || child.textContent?.trim() === 'Usage') continue;
        if (!budgetView.hidden.has(child)) budgetView.hidden.set(child, child.hidden);
        if (!child.hidden) child.hidden = true;
      }
      return;
    }
    clearBudgetView();
    const panel = document.createElement('div');
    panel.dataset.agyBudgetPanel = '';
    panel.style.cssText = 'min-width:260px;max-width:380px;padding:8px 12px;line-height:1.6;color:inherit';
    const hidden = new Map<HTMLElement, HTMLElement['hidden']>();
    for (const child of Array.from(menu.children)) {
      if (!(child instanceof HTMLElement) || child.textContent?.trim() === 'Usage') continue;
      hidden.set(child, child.hidden);
      child.hidden = true;
    }
    menu.append(panel);
    budgetView = { menu, panel, model, hidden };
    void loadBudget(budgetView);
  }
  const rememberTrigger = (event: Event) => {
    const node = event.target instanceof Element ? event.target : undefined;
    const trigger = node?.closest<HTMLElement>(triggerSelector);
    if (trigger) { activeTrigger = trigger; schedule(); }
  };
  document.addEventListener('pointerdown', rememberTrigger, true);
  document.addEventListener('focusin', rememberTrigger, true);
  let namesAt = 0;
  let namesPending = false;
  const visible = (element: HTMLElement) => {
    for (let current: HTMLElement | null = element; current; current = current.parentElement) {
      if (current.hidden || current.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const text = (element: HTMLElement) => {
    const clone = element.querySelector('[data-agy-effort-badge]') ? (element.cloneNode(true) as HTMLElement) : element;
    if (clone !== element) {
      for (const badge of Array.from(clone.querySelectorAll('[data-agy-effort-badge]'))) badge.remove();
    }
    return (clone.textContent || '').replace(/[▾▲▼◂▸◀▶]/g, '').replace(/\s+/g, ' ').trim();
  };
  const idFrom = (value: unknown): string | undefined => typeof value === 'string' && uuid.test(value) ? value : undefined;
  const composers = () => {
    // Native 2.23 also puts .no-focus-agent-input on the model toolbar itself.
    // A composer must contain an editor; a styling class alone is not an editor.
    const editorSelector = 'textarea, [role="combobox"][contenteditable="true"]';
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(composerSelector))
      .filter((candidate) => visible(candidate) && (candidate.matches(editorSelector) || candidate.querySelector(editorSelector)));
    return candidates
      .filter((candidate) => !candidates.some((other) => other !== candidate && candidate.contains(other)))
      .sort((a, b) => Number(b.matches(editorSelector)) - Number(a.matches(editorSelector)));
  };

  function conversationIdentity(element: HTMLElement): string | undefined {
    for (const attr of ['data-conversation-id', 'data-cascade-id']) {
      const id = idFrom(element.getAttribute(attr));
      if (id) return id;
    }
    // Only named conversation properties are identities. Never accept arbitrary React UUIDs,
    // message IDs, tool IDs, storage entries, or the most recently modified conversation.
    try {
      const key = Object.keys(element).find((name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'));
      let fiber = key ? (element as unknown as Record<string, ConversationFiber>)[key] : undefined;
      for (let depth = 0; fiber && depth < 80; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== 'object') continue;
        for (const value of [
          props.conversationId, props.cascadeId, props.activeConversationId, props.currentConversationId,
          props.conversation?.id, props.cascade?.id,
        ]) {
          const id = idFrom(value);
          if (id) return id;
        }
      }
    } catch {
      /* Unknown React layout: leave identity unavailable. */
    }
    return undefined;
  }

  function readTarget(composer: HTMLElement): Target | undefined {
    if (!composer.isConnected || !visible(composer)) return undefined;
    let scope = composer;
    let trigger = scope.querySelector<HTMLElement>(triggerSelector);
    // Standalone 2.23 uses a Lexical contenteditable. Its model toolbar is a sibling,
    // so stop at the closest container with one model control instead of searching the page.
    if (composer.matches('[data-lexical-editor], [contenteditable="true"]')) {
      for (let depth = 0; !trigger && depth < 6 && scope.parentElement && scope.parentElement !== document.body; depth++) {
        scope = scope.parentElement;
        const controls = Array.from(scope.querySelectorAll<HTMLElement>(triggerSelector)).filter(visible);
        if (controls.length > 1) break;
        if (controls.length === 1) trigger = controls[0];
      }
    }
    if (!trigger) {
      trigger = Array.from(scope.querySelectorAll<HTMLElement>('button, [role="button"]')).find((button) => {
        if (button.hasAttribute('data-agy-context-ring') || !visible(button)) return false;
        const name = text(button);
        if (!name || name.length > 120 || /attach|add context|mention|send|submit/i.test(button.getAttribute('aria-label') || '')) return false;
        return customNames.includes(name.toLowerCase()) ||
          (/\b(gemini|claude|sonnet|opus|haiku|gpt|deepseek|qwen|llama|mistral)\b/i.test(name) &&
            !!button.querySelector('svg, .codicon-chevron-down'));
      });
    }
    if (!trigger || !visible(trigger)) return undefined;
    const modelName = text(trigger);
    if (!modelName) return undefined;
    let conversationId = conversationIdentity(composer) || conversationIdentity(trigger);
    const panel = composer.closest<HTMLElement>('[data-testid="conversation-view"], [data-testid="cascade-view"], [data-conversation-id], [data-cascade-id]');
    if (!conversationId && panel) conversationId = conversationIdentity(panel);
    // A route identifies only the sole composer; multi-pane/subagent views need their own IDs.
    if (!conversationId && composers().length === 1) {
      const route = `${window.location.pathname} ${window.location.hash}`;
      conversationId = idFrom(route.match(/(?:\/c\/|\/conversation\/)([a-f0-9-]{36})(?:[/?#\s]|$)/i)?.[1]);
    }
    return { trigger, modelName, conversationId, key: `${conversationId || ''}\n${modelName}` };
  }

  function render(state: State): void {
    const { usage, target, ring } = state;
    const limit = usage?.maxTokens;
    const estimated = usage?.source === 'estimated' && typeof usage.currentTokens === 'number' && Number.isFinite(usage.currentTokens);
    const count = estimated ? usage!.currentTokens! : 0;
    let description = estimated
      ? `Visible transcript estimate: ~${count.toLocaleString('en-US')} tokens`
      : 'Context usage unavailable';
    if (limit) description += ` / ${limit.toLocaleString('en-US')} context limit (${usage?.limitSource === 'configured' ? 'configured' : 'public catalog'})`;
    description += '. Hidden prompts, tool definitions and images are not included; actual usage can be higher.';
    if (!target.conversationId) description += ' The open conversation could not be identified.';
    if (!limit) description += ' Click to look up the model limit in the public catalog.';
    if (ring.title !== description) {
      ring.title = description;
      ring.setAttribute('aria-label', description);
    }
    // This is visibly marked as an estimate; no fabricated measured percentage or safe/unsafe color.
    const fraction = estimated && limit ? Math.max(0, Math.min(1, count / limit)) : 0;
    const svg = `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" opacity=".25" stroke-width="2"/><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="44" stroke-dashoffset="${(44 * (1 - fraction)).toFixed(2)}"/><text x="10" y="14" text-anchor="middle" font-size="12" fill="currentColor">${estimated ? '~' : '?'}</text></svg>`;
    if (ring.innerHTML !== svg) ring.innerHTML = svg;
    const parent = target.trigger.parentElement;
    if (parent) {
      if (!parent.hasAttribute('data-agy-context-toolbar')) parent.setAttribute('data-agy-context-toolbar', '');
      toolbarParents.add(parent);
    }
    if (target.trigger.nextElementSibling !== ring) target.trigger.insertAdjacentElement('afterend', ring);
  }

  async function request(state: State, force = false): Promise<void> {
    if (stopped || states.get(state.composer) !== state) return;
    if (state.inFlight) {
      if (force) state.queued = true;
      return;
    }
    if (!force && Date.now() - state.lastRequest < 3000) return;
    const requested = state.target;
    const discoverLimit = state.discover;
    state.discover = false;
    state.inFlight = true;
    state.lastRequest = Date.now();
    try {
      const usage: Usage = await ipcRenderer.invoke('storage:get-chat-context-usage', {
        conversationId: requested.conversationId,
        modelName: requested.modelName,
        discoverLimit,
      });
      const current = readTarget(state.composer);
      if (stopped || !current || states.get(state.composer) !== state) return;
      if (current.key !== requested.key) {
        state.target = current;
        state.usage = undefined;
        state.lastRequest = 0;
        state.queued = true;
        render(state);
        return;
      }
      if (usage.conversationId && usage.conversationId !== requested.conversationId) return;
      state.target = current;
      if (typeof usage.maxTokens === 'number' && Number.isSafeInteger(usage.maxTokens) && usage.maxTokens > 0) {
        if (usage.limitSource === 'public-catalog')
          limits.set(requested.modelName, { maxTokens: usage.maxTokens, limitSource: usage.limitSource, expires: Date.now() + 300_000 });
      } else {
        const cached = limits.get(requested.modelName);
        if (cached && Date.now() < cached.expires) Object.assign(usage, { maxTokens: cached.maxTokens, limitSource: cached.limitSource });
      }
      state.usage = usage;
      render(state);
    } catch {
      const current = readTarget(state.composer);
      if (states.get(state.composer) === state && current && current.key === requested.key) {
        state.usage = undefined;
        render(state);
      }
    } finally {
      state.inFlight = false;
      if (state.queued && !stopped && states.get(state.composer) === state) {
        state.queued = false;
        void request(state, true);
      }
    }
  }

  function refresh(force = false): void {
    if (stopped) return;
    if (!namesPending && Date.now() - namesAt > 30_000) {
      namesAt = Date.now();
      namesPending = true;
      void ipcRenderer.invoke('storage:get-custom-models').then((models: SavedModel[]) => {
        savedModels = Array.isArray(models) ? models : [];
        customNames = Array.isArray(models) ? models.flatMap((model) => [model.displayName, model.name])
          .filter((name): name is string => typeof name === 'string').map((name) => name.toLowerCase()) : [];
        schedule();
      }).catch(() => {}).finally(() => { namesPending = false; });
    }
    // One trigger owns one ring, even if future native DOM changes provide
    // several plausible composer containers for the same model control.
    const targets = new Map<HTMLElement, Target>();
    const triggers = new Set<HTMLElement>();
    for (const composer of composers()) {
      const target = readTarget(composer);
      if (target && !triggers.has(target.trigger)) {
        targets.set(composer, target);
        triggers.add(target.trigger);
      }
    }
    for (const [composer, state] of states) {
      if (!targets.has(composer)) {
        state.ring.remove();
        states.delete(composer);
      }
    }
    for (const [composer, target] of targets) {
      let state = states.get(composer);
      let changed = false;
      if (!state) {
        const ring = document.createElement('button');
        ring.type = 'button';
        ring.dataset.agyContextRing = '';
        ring.className = 'agy-context-usage';
        ring.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;flex:none;background:transparent;border:0;color:inherit;opacity:.75;padding:3px;cursor:help;';
        state = { composer, target, ring, inFlight: false, queued: false, discover: false, lastRequest: 0 };
        const ownState = state;
        ring.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          ownState.discover = !ownState.usage?.maxTokens;
          void request(ownState, true);
        });
        ring.addEventListener('mousedown', (event) => event.stopPropagation());
        states.set(composer, state);
        changed = true;
      } else if (state.target.key !== target.key) {
        state.usage = undefined;
        state.lastRequest = 0;
        changed = true;
      }
      state.target = target;
      render(state);
      void request(state, force || changed);
    }
    updateBudgetView();
  }

  function schedule(): void {
    if (stopped || debounce) return;
    debounce = setTimeout(() => { debounce = undefined; refresh(); }, 100);
  }
  const observer = new MutationObserver((records) => {
    if (records.some((record) => !(record.target instanceof Element && record.target.closest('[data-agy-context-ring]')))) schedule();
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'hidden', 'aria-hidden', 'data-state', 'data-conversation-id', 'data-cascade-id'] });
  const focus = () => refresh(true);
  const route = () => refresh(true);
  window.addEventListener('focus', focus);
  window.addEventListener('popstate', route);
  window.addEventListener('hashchange', route);
  // Polling also catches transcript appends with no renderer DOM change and missed SPA route events.
  const poll = setInterval(() => refresh(), 5000);
  window.addEventListener('pagehide', () => {
    stopped = true;
    clearBudgetView();
    document.removeEventListener('pointerdown', rememberTrigger, true);
    document.removeEventListener('focusin', rememberTrigger, true);
    observer.disconnect();
    if (debounce) clearTimeout(debounce);
    clearInterval(poll);
    window.removeEventListener('focus', focus);
    window.removeEventListener('popstate', route);
    window.removeEventListener('hashchange', route);
    for (const state of states.values()) state.ring.remove();
    states.clear();
    for (const parent of toolbarParents) parent.removeAttribute('data-agy-context-toolbar');
    toolbarParents.clear();
    style.remove();
  }, { once: true });
  refresh();
});
