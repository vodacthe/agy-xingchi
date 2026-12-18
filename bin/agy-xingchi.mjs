#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deploy, resolveResources } from '../scripts/deploy.mjs';
import { configureIde, inspectIde } from '../scripts/ide.mjs';
import { parseServiceOptions, serviceCommand } from '../scripts/proxy-service.mjs';
import { applyCliEnv, findAgyBinary, restoreCliEnv, statusCliEnv } from '../scripts/cli-env.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');

function printHelp() {
  console.log(`agy-xingchi — XingchiAPI & Beeknoee setup for agy CLI, Antigravity Desktop, and Antigravity IDE

Usage:
  agy-xingchi install --api-key <KEY> [options]
  agy-xingchi sync [--api-key <KEY>] [--models id1,id2]
  agy-xingchi add <model-id> [--format responses|anthropic|openai] [--effort none|low|medium|high|xhigh] [--name "Label"]
  agy-xingchi effort <none|low|medium|high|xhigh> [model-id]
  agy-xingchi remove <model-id-or-name>
  agy-xingchi models
  agy-xingchi quota
  agy-xingchi status
  agy-xingchi cli [agy args...]
  agy-xingchi proxy <start|stop|status|run> [--port 50999]
  agy-xingchi uninstall [--target all|desktop|ide|cli]

Beeknoee commands (also via agy-beeknoee <command>):
  agy-xingchi beeknoee install --api-key <KEY> [--models id1,id2] [options]
  agy-xingchi beeknoee sync [--api-key <KEY>] [--models id1,id2]
  agy-xingchi beeknoee add <model-id> [--api-key <KEY>] [--format openai|responses|anthropic] [--effort ...] [--name "Label"]
  agy-xingchi beeknoee effort <none|low|medium|high|xhigh> [model-id]
  agy-xingchi beeknoee models
  agy-xingchi beeknoee remove <model-id-or-name>
  agy-xingchi beeknoee cli [agy args...]
  agy-xingchi beeknoee status
  agy-xingchi beeknoee proxy <start|stop|status|run> [--port 50999]

Install options:
  --api-key <KEY>      Provider API key (or XINGCHI_API_KEY / BEEKNOEE_API_KEY env var)
  --target <TARGET>    all (default), cli, desktop, ide (comma-separated allowed)
  --wait               Wait for running Antigravity Desktop to exit before patching
  --models <IDS>       Optional comma-separated model IDs instead of full /v1/models sync
  --port <PORT>        Local proxy port (default: 50999)
  --resources <PATH>   Custom Antigravity Desktop or IDE resources directory
  -h, --help           Show help`);
}

function parseFlags(argv) {
  const opts = { positionals: [] };
  const valueFlags = {
    '--api-key': 'apiKey',
    '--target': 'target',
    '--models': 'models',
    '--format': 'format',
    '--effort': 'effort',
    '--name': 'name',
    '--port': 'port',
    '--resources': 'resources',
    '--data-dir': 'dataDir',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--wait') opts.wait = true;
    else if (valueFlags[arg]) {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a value`);
      opts[valueFlags[arg]] = next;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  return opts;
}

async function promptSecret(promptText) {
  if (!process.stdin.isTTY) return '';
  process.stdout.write(promptText);
  return await new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (buf) => {
      const ch = buf.toString('utf8');
      if (ch === '\r' || ch === '\n') {
        stdin.off('data', onData);
        if (typeof stdin.setRawMode === 'function') stdin.setRawMode(Boolean(wasRaw));
        stdin.pause();
        process.stdout.write('\n');
        resolve(value.trim());
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function formatBudget(quota) {
  if (!quota) return 'unavailable';
  const money = (n) => `$${Number(n).toFixed(2)}`;
  const kind = quota.source === 'budget' ? 'Budget' : 'Balance';
  let text = `${kind} remaining: ${money(quota.remaining)} USD`;
  if (quota.used !== undefined && quota.limit !== undefined) {
    text += ` (used ${money(quota.used)} / ${money(quota.limit)})`;
  }
  return text;
}

function loadManager(dataDir = DEFAULT_DATA_DIR) {
  const cryptoStore = require(path.join(ROOT, 'dist', 'cryptoStore.js'));
  const { createModelManager } = require(path.join(ROOT, 'dist', 'modelManagement.js'));
  cryptoStore.configureCredentialDirectory(dataDir);
  return createModelManager(dataDir, cryptoStore);
}

function isWindowsDesktopRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return /Antigravity\.exe/i.test(out);
  } catch {
    return false;
  }
}

async function waitForDesktopExit() {
  if (!isWindowsDesktopRunning()) return;
  console.log('Waiting for Antigravity Desktop (Antigravity.exe) to close completely...');
  while (isWindowsDesktopRunning()) {
    await new Promise((done) => setTimeout(done, 2000));
  }
}

function normalizeTargets(targetArg = 'all') {
  const parts = targetArg
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allowed = new Set(['all', 'desktop', 'ide', 'cli']);
  for (const part of parts) {
    if (!allowed.has(part)) throw new Error(`Invalid target "${part}". Use all, desktop, ide, or cli.`);
  }
  if (parts.includes('all')) return new Set(['desktop', 'ide', 'cli']);
  return new Set(parts);
}

async function cmdInstall(argv, provider = 'xingchi') {
  const opts = parseFlags(argv);
  const dataDir = opts.dataDir || DEFAULT_DATA_DIR;
  const port = opts.port ? Number(opts.port) : 50999;
  const targets = normalizeTargets(opts.target);
  const manager = loadManager(dataDir);
  const isBeeknoee = provider === 'beeknoee';
  const label = isBeeknoee ? 'Beeknoee' : 'Xingchi';

  let apiKey = opts.apiKey || (isBeeknoee ? process.env.BEEKNOEE_API_KEY : process.env.XINGCHI_API_KEY) || '';
  const hasSavedProvider = manager.store.read().some((m) => m.provider === provider);
  if (!apiKey && !hasSavedProvider) {
    apiKey = await promptSecret(`Enter ${label} API key: `);
  }
  const explicitModels = opts.models ? opts.models.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const existingCount = manager.store.read().filter((m) => m.provider === provider).length;
  try {
    if (isBeeknoee) {
      const syncResult = await manager.syncBeeknoee({
        ...(apiKey ? { apiKey } : {}),
        ...(explicitModels ? { models: explicitModels } : {}),
      });
      console.log(`[Beeknoee] Synced ${syncResult.count} model(s).`);
    } else {
      const syncResult = await manager.syncXingchi({
        ...(apiKey ? { apiKey } : {}),
        ...(explicitModels ? { models: explicitModels } : {}),
      });
      console.log(
        `[Xingchi] Synced ${syncResult.count} model(s).${syncResult.quota ? ' ' + formatBudget(syncResult.quota) : ''}`,
      );
    }
  } catch (error) {
    if (existingCount > 0 && /Could not connect to/i.test(error.message || '')) {
      console.warn(`[${label}] Sync skipped (${error.message}); keeping ${existingCount} saved model(s).`);
    } else {
      throw error;
    }
  }

  const results = {};

  if (targets.has('cli') || targets.has('ide')) {
    try {
      results.proxy = await serviceCommand({ command: 'start', port, dataDirectory: dataDir });
      console.log(`[Proxy] ${results.proxy.status} at ${results.proxy.endpoint}`);
    } catch (error) {
      results.proxy = { error: error.message };
      console.warn(`[Proxy] Failed: ${error.message}`);
    }
  }

  if (targets.has('cli')) {
    try {
      results.cli = applyCliEnv({ port });
      if (results.cli.method === 'launcher') {
        console.log(
          `[agy CLI] Ready — run "${isBeeknoee ? 'agy-beeknoee cli' : 'agy-xingchi cli'}" (proxy: ${results.cli.endpoint})`,
        );
      } else {
        console.log(`[agy CLI] Configured CLOUD_CODE_URL=${results.cli.endpoint}`);
      }
    } catch (error) {
      results.cli = { error: error.message };
      console.warn(`[agy CLI] Failed: ${error.message}`);
    }
  }

  if (targets.has('ide')) {
    try {
      results.ide = configureIde({ action: 'apply', port, ...(opts.resources ? { resources: opts.resources } : {}) });
      console.log(`[Antigravity IDE] ${results.ide.status} (${results.ide.ideVersion || results.ide.version})`);
    } catch (error) {
      if (error.code === 'IDE_NOT_FOUND' && !opts.resources) {
        results.ide = { skipped: 'not installed' };
      } else {
        results.ide = { error: error.message };
        console.warn(`[Antigravity IDE] Skipped/failed: ${error.message}`);
      }
    }
  }

  if (targets.has('desktop')) {
    try {
      const resources = resolveResources(opts.resources);
      if (isWindowsDesktopRunning()) {
        if (opts.wait) {
          await waitForDesktopExit();
        } else {
          results.desktop = { deferred: 'running' };
          console.log('[Antigravity Desktop] Running right now — close Antigravity Desktop and run:');
          console.log(
            isBeeknoee
              ? '  agy-beeknoee install --target desktop --wait'
              : '  agy-xingchi install --target desktop --wait',
          );
        }
      }
      if (!results.desktop) {
        results.desktop = await deploy({ resources });
        console.log(`[Antigravity Desktop] ${results.desktop.action} OK (${results.desktop.version})`);
      }
    } catch (error) {
      if (error.code === 'APP_NOT_FOUND' && !opts.resources) {
        results.desktop = { skipped: 'not installed' };
      } else {
        results.desktop = { error: error.message };
        console.warn(`[Antigravity Desktop] Skipped/failed: ${error.message}`);
      }
    }
  }

  console.log('\nReady:');
  if (isBeeknoee) {
    console.log('  agy-beeknoee cli    # launch agy CLI immediately with Beeknoee models');
  } else {
    console.log('  agy-xingchi cli     # launch agy CLI immediately with Xingchi models');
    console.log('  agy-xingchi quota   # check remaining USD balance');
  }
}

async function cmdUninstall(argv) {
  const opts = parseFlags(argv);
  const targets = normalizeTargets(opts.target);
  const dataDir = opts.dataDir || DEFAULT_DATA_DIR;

  if (targets.has('cli')) {
    console.log('[agy CLI]', restoreCliEnv().method, 'cleared');
  }
  if (targets.has('ide')) {
    try {
      const res = configureIde({ action: 'restore', ...(opts.resources ? { resources: opts.resources } : {}) });
      console.log('[Antigravity IDE]', res.status);
    } catch (error) {
      if (error.code !== 'IDE_NOT_FOUND') console.warn('[Antigravity IDE]', error.message);
    }
  }
  if (targets.has('desktop')) {
    try {
      const resources = resolveResources(opts.resources);
      if (opts.wait) await waitForDesktopExit();
      const res = await deploy({ restore: true, resources });
      console.log('[Antigravity Desktop]', res.action);
    } catch (error) {
      if (error.code !== 'APP_NOT_FOUND') console.warn('[Antigravity Desktop]', error.message);
    }
  }
  if (targets.has('cli') || targets.has('ide')) {
    try {
      const res = await serviceCommand({ command: 'stop', port: opts.port ? Number(opts.port) : 50999, dataDirectory: dataDir });
      console.log('[Proxy]', res.status);
    } catch (error) {
      console.warn('[Proxy]', error.message);
    }
  }
}

async function cmdStatus(argv) {
  const opts = parseFlags(argv);
  const dataDir = opts.dataDir || DEFAULT_DATA_DIR;
  const port = opts.port ? Number(opts.port) : 50999;
  const manager = loadManager(dataDir);
  const models = manager.store.list();
  const proxy = await serviceCommand({ command: 'status', port, dataDirectory: dataDir });
  const cli = statusCliEnv();

  let desktop = { installed: false };
  try {
    const check = await deploy({ check: true, ...(opts.resources ? { resources: opts.resources } : {}) });
    desktop = { installed: true, version: check.version, patched: check.patched, running: isWindowsDesktopRunning() };
  } catch (error) {
    desktop = { installed: false, note: error.message };
  }

  let ide = { installed: false };
  try {
    const check = configureIde({ action: 'status', ...(opts.resources ? { resources: opts.resources } : {}) });
    ide = { installed: true, version: check.ideVersion || check.version, status: check.status, endpoint: check.endpoint };
  } catch (error) {
    ide = { installed: false, note: error.message };
  }

  const xingchiModels = models.filter((m) => m.provider === 'xingchi').length;
  const beeknoeeModels = models.filter((m) => m.provider === 'beeknoee').length;
  console.log(JSON.stringify({ xingchiModels, beeknoeeModels, proxy, cli, desktop, ide }, null, 2));
}

async function runBeeknoeeCli(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return;
  }
  if (sub === 'install') return await cmdInstall(rest, 'beeknoee');
  if (sub === 'uninstall') return await cmdUninstall(rest);
  if (sub === 'status') return await cmdStatus(rest);
  if (sub === 'sync') {
    const opts = parseFlags(rest);
    const manager = loadManager(opts.dataDir);
    const explicitModels = opts.models ? opts.models.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const apiKey = opts.apiKey || process.env.BEEKNOEE_API_KEY;
    const res = await manager.syncBeeknoee({
      ...(apiKey ? { apiKey } : {}),
      ...(explicitModels ? { models: explicitModels } : {}),
    });
    console.log(`Synced ${res.count} Beeknoee model(s).`);
    return;
  }
  if (sub === 'add') {
    const opts = parseFlags(rest);
    const modelId = opts.positionals[0];
    if (!modelId) {
      throw new Error(
        'Usage: agy-beeknoee add <model-id> [--api-key <KEY>] [--format openai|responses|anthropic] [--effort high|medium|low|none]',
      );
    }
    const manager = loadManager(opts.dataDir);
    const apiKey = opts.apiKey || process.env.BEEKNOEE_API_KEY;
    const res = manager.addBeeknoeeModel({
      modelId,
      ...(opts.format ? { apiFormat: opts.format } : {}),
      ...(opts.effort ? { reasoningEffort: opts.effort } : {}),
      ...(opts.name ? { displayName: opts.name } : {}),
      ...(apiKey ? { apiKey } : {}),
    });
    console.log(`Added ${res.model.displayName} (${res.model.externalModelName} · ${res.model.apiFormat})`);
    return;
  }
  if (sub === 'effort') {
    const opts = parseFlags(rest);
    const level = opts.positionals[0];
    const target = opts.positionals[1];
    const allowed = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    if (!level || !allowed.has(level)) {
      throw new Error('Usage: agy-beeknoee effort <none|low|medium|high|xhigh> [model-id]');
    }
    const manager = loadManager(opts.dataDir);
    const saved = manager.store.list();
    let updated = 0;
    for (const model of saved) {
      if (model.provider !== 'beeknoee') continue;
      if (target && model.name !== target && model.externalModelName !== target && model.name !== `models/beeknoee/${target}`) {
        continue;
      }
      manager.store.save({ ...model, reasoningEffort: level });
      updated++;
    }
    if (!updated) throw new Error(target ? `Model not found: ${target}` : 'No Beeknoee models configured.');
    console.log(`Updated reasoningEffort=${level} on ${updated} Beeknoee model(s).`);
    return;
  }
  if (sub === 'remove') {
    const opts = parseFlags(rest);
    const target = opts.positionals[0];
    if (!target) throw new Error('Usage: agy-beeknoee remove <model-id-or-name>');
    const manager = loadManager(opts.dataDir);
    const saved = manager.store
      .read()
      .find(
        (m) =>
          m.provider === 'beeknoee' &&
          (m.name === target || m.externalModelName === target || m.name === `models/beeknoee/${target}`),
      );
    if (!saved) throw new Error(`Model not found: ${target}`);
    manager.store.delete(saved.name);
    console.log(`Removed ${saved.name}`);
    return;
  }
  if (sub === 'models') {
    const opts = parseFlags(rest);
    const manager = loadManager(opts.dataDir);
    for (const model of manager.store.list()) {
      if (model.provider !== 'beeknoee') continue;
      const priceCol = typeof model.priceLabel === 'string' && model.priceLabel ? `\t${model.priceLabel}` : '';
      console.log(`${model.name}\t${model.apiFormat}\t${model.enabled === false ? 'disabled' : 'enabled'}\t${model.displayName}${priceCol}`);
    }
    return;
  }
  if (sub === 'proxy') {
    const result = await serviceCommand(parseServiceOptions(rest));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (sub === 'cli') {
    await serviceCommand({ command: 'start', port: 50999, dataDirectory: DEFAULT_DATA_DIR });
    const agy = findAgyBinary();
    if (!agy) throw new Error('Antigravity CLI (agy) was not found in PATH.');
    const child = spawnSync(agy, rest, {
      stdio: 'inherit',
      env: { ...process.env, CLOUD_CODE_URL: 'http://127.0.0.1:50999' },
    });
    process.exitCode = child.status ?? 0;
    return;
  }
  throw new Error(`Unknown beeknoee command: ${sub}`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    printHelp();
    return;
  }
  if (command === 'beeknoee') return await runBeeknoeeCli(rest);
  if (command === 'install') return await cmdInstall(rest, 'xingchi');
  if (command === 'uninstall') return await cmdUninstall(rest);
  if (command === 'status') return await cmdStatus(rest);
  if (command === 'sync') {
    const opts = parseFlags(rest);
    const manager = loadManager(opts.dataDir);
    const explicitModels = opts.models ? opts.models.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const res = await manager.syncXingchi({
      ...(opts.apiKey || process.env.XINGCHI_API_KEY ? { apiKey: opts.apiKey || process.env.XINGCHI_API_KEY } : {}),
      ...(explicitModels ? { models: explicitModels } : {}),
    });
    console.log(`Synced ${res.count} Xingchi model(s).${res.quota ? ' ' + formatBudget(res.quota) : ''}`);
    return;
  }
  if (command === 'add') {
    const opts = parseFlags(rest);
    const modelId = opts.positionals[0];
    if (!modelId) throw new Error('Usage: agy-xingchi add <model-id> [--format responses|anthropic|openai] [--effort high|medium|low|none]');
    const manager = loadManager(opts.dataDir);
    const res = manager.addXingchiModel({
      modelId,
      ...(opts.format ? { apiFormat: opts.format } : {}),
      ...(opts.effort ? { reasoningEffort: opts.effort } : {}),
      ...(opts.name ? { displayName: opts.name } : {}),
      ...(opts.apiKey || process.env.XINGCHI_API_KEY ? { apiKey: opts.apiKey || process.env.XINGCHI_API_KEY } : {}),
    });
    console.log(`Added ${res.model.displayName} (${res.model.externalModelName} · ${res.model.apiFormat})`);
    return;
  }
  if (command === 'effort') {
    const opts = parseFlags(rest);
    const level = opts.positionals[0];
    const target = opts.positionals[1];
    const allowed = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    if (!level || !allowed.has(level)) {
      throw new Error('Usage: agy-xingchi effort <none|low|medium|high|xhigh> [model-id]');
    }
    const manager = loadManager(opts.dataDir);
    const saved = manager.store.list();
    let updated = 0;
    for (const model of saved) {
      if (model.provider !== 'xingchi') continue;
      if (target && model.name !== target && model.externalModelName !== target && model.name !== `models/xingchi/${target}`) continue;
      manager.store.save({ ...model, reasoningEffort: level });
      updated++;
    }
    if (!updated) throw new Error(target ? `Model not found: ${target}` : 'No Xingchi models configured.');
    console.log(`Updated reasoningEffort=${level} on ${updated} Xingchi model(s).`);
    return;
  }
  if (command === 'remove') {
    const opts = parseFlags(rest);
    const target = opts.positionals[0];
    if (!target) throw new Error('Usage: agy-xingchi remove <model-id-or-name>');
    const manager = loadManager(opts.dataDir);
    const saved = manager.store
      .read()
      .find(
        (m) =>
          m.name === target ||
          m.externalModelName === target ||
          m.name === `models/xingchi/${target}` ||
          m.name === `models/beeknoee/${target}`,
      );
    if (!saved) throw new Error(`Model not found: ${target}`);
    manager.store.delete(saved.name);
    console.log(`Removed ${saved.name}`);
    return;
  }
  if (command === 'models') {
    const opts = parseFlags(rest);
    const manager = loadManager(opts.dataDir);
    for (const model of manager.store.list()) {
      const priceCol = typeof model.priceLabel === 'string' && model.priceLabel ? `\t${model.priceLabel}` : '';
      console.log(`${model.name}\t${model.apiFormat}\t${model.enabled === false ? 'disabled' : 'enabled'}\t${model.displayName}${priceCol}`);
    }
    return;
  }
  if (command === 'quota') {
    const opts = parseFlags(rest);
    const manager = loadManager(opts.dataDir);
    const res = await manager.getModelQuota();
    console.log(formatBudget(res.quota));
    return;
  }
  if (command === 'proxy') {
    const result = await serviceCommand(parseServiceOptions(rest));
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'cli') {
    await serviceCommand({ command: 'start', port: 50999, dataDirectory: DEFAULT_DATA_DIR });
    const agy = findAgyBinary();
    if (!agy) throw new Error('Antigravity CLI (agy) was not found in PATH.');
    const child = spawnSync(agy, rest, {
      stdio: 'inherit',
      env: { ...process.env, CLOUD_CODE_URL: 'http://127.0.0.1:50999' },
    });
    process.exitCode = child.status ?? 0;
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}
