#!/usr/bin/env node
/** Configure Antigravity IDE (2.5.5 core and 2.6.0–2.10.0+ hub, including 2.8.0) for agy-xingchi. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SETTING = 'jetski.cloudCodeUrl';
const HASH = /^[a-f0-9]{64}$/;
const MAX_SETTINGS = 4 * 1024 * 1024;
const HUB_ENV_ANCHOR = 'AGY_ENABLE_HUB:"1",ANTIGRAVITY_VSCODE_HOST:"1",ANTIGRAVITY_AUTH_SUCCESS_APP:n.env.uriScheme||"vscode"};';
const HUB_CLOUD_CODE_MARKER = 'agyCloudCodeUrl';
const HUB_ENV_INJECTION =
  'if(!c.CLOUD_CODE_URL){var agyCloudCodeUrl=n.workspace.getConfiguration().get("jetski.cloudCodeUrl");if(typeof agyCloudCodeUrl==="string"&&/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(agyCloudCodeUrl))c.CLOUD_CODE_URL=agyCloudCodeUrl}';
const HUB_ENV_ANCHOR_290 = 'ANTIGRAVITY_AUTH_SUCCESS_APP:l.env.uriScheme||"vscode"};';
const HUB_ENV_INJECTION_290 =
  'if(!c.CLOUD_CODE_URL){var agyCloudCodeUrl=l.workspace.getConfiguration().get("jetski.cloudCodeUrl");if(typeof agyCloudCodeUrl==="string"&&/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(agyCloudCodeUrl))c.CLOUD_CODE_URL=agyCloudCodeUrl}';
const HUB_LAYOUTS = [
  { anchor: HUB_ENV_ANCHOR, injection: HUB_ENV_INJECTION },
  { anchor: HUB_ENV_ANCHOR_290, injection: HUB_ENV_INJECTION_290 },
];

function hubLayout(text) {
  const matches = HUB_LAYOUTS.filter((layout) => text.split(layout.anchor).length === 2);
  return matches.length === 1 ? matches[0] : null;
}
function fail(code, message) {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}
function exists(filename) {
  try {
    fs.lstatSync(filename);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function noLinks(filename) {
  const resolved = path.resolve(filename);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) fail('UNSAFE_PATH', `Refusing linked path: ${current}`);
  }
}
function read(filename) {
  noLinks(filename);
  if (!exists(filename)) return null;
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.size > MAX_SETTINGS) fail('INVALID_SETTINGS', 'Expected settings file smaller than 4 MB.');
  return fs.readFileSync(filename);
}
function readBounded(filename) {
  noLinks(filename);
  if (!exists(filename)) return null;
  const stat = fs.statSync(filename);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
  return fs.readFileSync(filename);
}
function jsonFile(filename) {
  noLinks(filename);
  try {
    return JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    fail('UNSUPPORTED_IDE', `Cannot read ${filename}.`);
  }
}

export function parseSettings(source) {
  if (Buffer.byteLength(source, 'utf8') > MAX_SETTINGS) fail('INVALID_SETTINGS', 'Settings exceed 4 MB.');
  let offset = 0;
  const tokens = [];
  while (offset < source.length) {
    const start = offset;
    const char = source[offset];
    if (/\s/.test(char) || (offset === 0 && char === '\ufeff')) {
      offset++;
      continue;
    }
    if (source.startsWith('//', offset)) {
      const end = source.indexOf('\n', offset + 2);
      offset = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('/*', offset)) {
      const end = source.indexOf('*/', offset + 2);
      if (end < 0) fail('INVALID_SETTINGS', 'Unterminated comment.');
      offset = end + 2;
      continue;
    }
    if ('{}[]:,'.includes(char)) {
      tokens.push({ kind: char, start, end: ++offset });
      continue;
    }
    if (char === '"') {
      offset++;
      while (offset < source.length) {
        if (source[offset] === '\\') {
          offset += 2;
          continue;
        }
        if (source[offset++] === '"') break;
      }
      let value;
      try {
        value = JSON.parse(source.slice(start, offset));
      } catch {
        fail('INVALID_SETTINGS', 'Invalid JSON string.');
      }
      tokens.push({ kind: 'string', start, end: offset, value });
      continue;
    }
    const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(source.slice(offset));
    if (!literal) fail('INVALID_SETTINGS', `Unexpected token at offset ${offset}.`);
    offset += literal[0].length;
    tokens.push({ kind: 'literal', start, end: offset, value: JSON.parse(literal[0]) });
  }
  let index = 0;
  const take = (kind) => {
    const token = tokens[index++];
    if (!token || token.kind !== kind) fail('INVALID_SETTINGS', `Expected ${kind}.`);
    return token;
  };
  const value = (depth = 0) => {
    if (depth > 100) fail('INVALID_SETTINGS', 'Settings nesting is too deep.');
    const token = tokens[index];
    if (!token) fail('INVALID_SETTINGS', 'Missing JSON value.');
    if (token.kind === 'string' || token.kind === 'literal') {
      index++;
      return token;
    }
    if (token.kind !== '{' && token.kind !== '[') fail('INVALID_SETTINGS', 'Expected a JSON value.');
    index++;
    const object = token.kind === '{';
    const close = object ? '}' : ']';
    const entries = [];
    const names = new Set();
    while (tokens[index]?.kind !== close) {
      let key;
      if (object) {
        key = take('string');
        take(':');
        if (names.has(key.value)) fail('INVALID_SETTINGS', `Duplicate setting: ${key.value}`);
        names.add(key.value);
      }
      const item = value(depth + 1);
      const entry = { key, value: item, start: key?.start ?? item.start, end: item.end };
      entries.push(entry);
      if (tokens[index]?.kind === close) break;
      entry.comma = take(',');
    }
    const end = take(close);
    return { kind: token.kind, start: token.start, end: end.end, close: end.start, entries };
  };
  const root = value();
  if (root.kind !== '{' || index !== tokens.length) fail('INVALID_SETTINGS', 'Settings must contain one JSON object.');
  return root;
}
function setting(source) {
  return parseSettings(source).entries.find((entry) => entry.key.value === SETTING);
}
export function editSetting(source, rawValue) {
  const tree = parseSettings(source);
  const position = tree.entries.findIndex((entry) => entry.key.value === SETTING);
  const entry = tree.entries[position];
  let result;
  if (entry && rawValue !== null) {
    result = source.slice(0, entry.value.start) + rawValue + source.slice(entry.value.end);
  } else if (entry) {
    const edits = [{ start: entry.start, end: entry.end }];
    const comma = entry.comma || tree.entries[position - 1]?.comma;
    if (comma) edits.push({ start: comma.start, end: comma.end });
    result = source;
    for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + result.slice(edit.end);
  } else if (rawValue !== null) {
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const last = tree.entries.at(-1);
    result = source;
    if (last && !last.comma) result = result.slice(0, last.end) + ',' + result.slice(last.end);
    const closing = tree.close + (last && !last.comma ? 1 : 0);
    result = result.slice(0, closing) + `${newline}  ${JSON.stringify(SETTING)}: ${rawValue}${newline}` + result.slice(closing);
  } else {
    result = source;
  }
  parseSettings(result);
  return result;
}

export function proxyEndpoint(options = {}) {
  const port = options.port === undefined ? 50999 : Number(options.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('INVALID_PORT', 'Choose a port from 1024 to 65535.');
  return `http://127.0.0.1:${port}`;
}

function hubLauncherPath(app) {
  return path.join(app, 'extensions/agy/vscode/extension.js');
}

function coreEndpointSupport(app, product) {
  if (!/^antigravity(?: ide)?$/i.test(product.nameShort || '')) return false;
  const extensionRoot = path.join(app, 'extensions/antigravity');
  const manifest = path.join(extensionRoot, 'package.json');
  if (!exists(manifest)) return false;
  const core = readBounded(path.join(app, 'out/main.js'))?.toString('utf8') || '';
  const launcher = readBounded(path.join(extensionRoot, 'dist/extension.js'))?.toString('utf8') || '';
  return (
    core.includes('cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")') &&
    core.includes('this.makePostRequest("v1internal:fetchAvailableModels",') &&
    /\.client\.setCloudCodeURL\([^;]{0,200}\{url:await this\.getCloudCodeUrl\(\)\}/.test(core) &&
    /const ([\w$]+)=await [\w$]+\.getCloudCodeUrl\(\);[\w$]+\.push\("--cloud_code_endpoint",\1\)/.test(launcher)
  );
}

/** Structural verification for IDE 2.6.0–2.10.0+ hub builds (including verified 2.8.0). */
function hubEndpointSupport(app, pkg, product) {
  if (
    pkg.version !== '1.107.0' ||
    !/^antigravity(?: ide)?$/i.test(product.nameShort || '') ||
    !/^[a-z0-9-]+$/i.test(product.applicationName || '')
  ) {
    return false;
  }
  const manifest = path.join(app, 'extensions/agy/package.json');
  if (!exists(manifest)) return false;
  const extension = jsonFile(manifest);
  if (extension.name !== 'google-antigravity' || extension.publisher !== 'google' || extension.main !== './dist/extension.js') {
    return false;
  }
  const core = readBounded(path.join(app, 'out/main.js'));
  const launcher = readBounded(hubLauncherPath(app));
  if (!core || !launcher) return false;
  const coreText = core.toString('utf8');
  const launcherText = launcher.toString('utf8');
  return (
    coreText.includes('cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")') &&
    coreText.includes('this.makePostRequest("v1internal:fetchAvailableModels",') &&
    launcherText.includes('["--hub"') &&
    launcherText.includes('"--app_data_dir=antigravity"') &&
    launcherText.includes('AGY_ENABLE_HUB:"1"') &&
    (launcherText.includes(HUB_CLOUD_CODE_MARKER) || hubLayout(launcherText) !== null)
  );
}

function hubInjection(original, layout) {
  return Buffer.from(original.toString('utf8').replace(layout.anchor, layout.anchor + layout.injection));
}

function atomic(filename, contents) {
  noLinks(filename);
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const mode = exists(filename) ? fs.statSync(filename).mode & 0o777 : 0o600;
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode });
    fs.renameSync(temporary, filename);
  } finally {
    if (exists(temporary)) fs.unlinkSync(temporary);
  }
}

function syncHubLauncher(info, names) {
  if (info.declaredBy !== 'core:antigravity-ide-hub') return {};
  const filename = hubLauncherPath(info.app);
  const current = readBounded(filename);
  if (!current) fail('UNSUPPORTED_IDE', 'The IDE language-server launcher was not found.');
  const source = current.toString('utf8');
  const backupName = path.join(names.directory, 'launcher.original.js');
  if (source.includes(HUB_CLOUD_CODE_MARKER)) {
    const backup = readBounded(backupName);
    const layout = backup && hubLayout(backup.toString('utf8'));
    if (!backup || !layout || !current.equals(hubInjection(backup, layout))) {
      return { launcher: { path: filename, originalHash: hash(backup || current), patchedHash: hash(current) }, launcherChanged: false };
    }
    return { launcher: { path: filename, originalHash: hash(backup), patchedHash: hash(current) }, launcherChanged: false };
  }
  const layout = hubLayout(source);
  if (!layout) fail('UNSUPPORTED_IDE', 'IDE launcher does not contain a recognized hub environment hook.');
  const patched = hubInjection(current, layout);
  noLinks(backupName);
  atomic(backupName, current);
  try {
    atomic(filename, patched);
  } catch (error) {
    if (exists(backupName)) fs.unlinkSync(backupName);
    throw error;
  }
  return { launcher: { path: filename, originalHash: hash(current), patchedHash: hash(patched) }, launcherChanged: true };
}

function restoreHubLauncher(info, state, names) {
  if (!state?.launcher) return false;
  const filename = hubLauncherPath(info.app);
  const backup = readBounded(path.join(names.directory, 'launcher.original.js'));
  const current = readBounded(filename);
  if (!backup || !current || hash(backup) !== state.launcher.originalHash || hash(current) !== state.launcher.patchedHash) {
    return false;
  }
  atomic(filename, backup);
  return true;
}

export function inspectIde(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const initial = options.resources
    ? [path.resolve(options.resources)]
    : platform === 'win32'
      ? [
          path.join(env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Programs/Antigravity IDE'),
          path.join(env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'Programs/Antigravity'),
        ]
      : platform === 'darwin'
        ? ['/Applications/Antigravity IDE.app', path.join(home, 'Applications/Antigravity IDE.app')]
        : ['/opt/antigravity-ide', '/usr/share/antigravity-ide', path.join(home, '.local/share/antigravity-ide')];
  const candidates = initial.flatMap((root) => [root, path.join(root, 'resources'), path.join(root, 'Contents/Resources')]);
  for (const resources of candidates) {
    const app = path.join(resources, 'app');
    if (!exists(path.join(app, 'package.json'))) continue;
    noLinks(app);
    const pkg = jsonFile(path.join(app, 'package.json'));
    const product = jsonFile(path.join(app, 'product.json'));
    if (
      String(pkg.main).replace(/^\.\//, '') !== 'out/main.js' ||
      !exists(path.join(app, 'out/main.js')) ||
      !/^antigravity(?: ide)?$/i.test(product.nameShort || '')
    ) {
      continue;
    }
    noLinks(path.join(app, 'out/main.js'));
    let declaredBy;
    if (coreEndpointSupport(app, product)) declaredBy = 'core:antigravity-ide-core';
    if (!declaredBy && hubEndpointSupport(app, pkg, product)) declaredBy = 'core:antigravity-ide-hub';
    if (!declaredBy) fail('UNSUPPORTED_IDE', `This IDE installation did not match a verified endpoint hook; no files changed.`);
    const userRoot =
      platform === 'win32'
        ? path.join(env.APPDATA || path.join(home, 'AppData/Roaming'), product.nameShort)
        : platform === 'darwin'
          ? path.join(home, 'Library/Application Support', product.nameShort)
          : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), product.nameShort);
    const settings = path.resolve(options.settings || path.join(userRoot, 'User/settings.json'));
    noLinks(settings);
    return {
      resources: path.resolve(resources),
      app,
      settings,
      version: String(pkg.version || 'unknown'),
      ideVersion: typeof product.ideVersion === 'string' ? product.ideVersion : undefined,
      product,
      declaredBy,
      platform,
    };
  }
  fail('IDE_NOT_FOUND', 'No Antigravity IDE found.');
}

function paths(info) {
  const directory = `${info.settings}.agy-xingchi-patch`;
  return {
    directory,
    state: path.join(directory, 'state.json'),
    backup: path.join(directory, 'original.jsonc'),
    lock: path.join(directory, 'lock'),
  };
}
function loadState(info) {
  const names = paths(info);
  noLinks(names.state);
  noLinks(names.backup);
  if (!exists(names.state)) return null;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(names.state, 'utf8'));
  } catch {
    fail('INVALID_STATE', 'Cannot read IDE patch manifest.');
  }
  const backup = read(names.backup);
  if (!backup || hash(backup) !== state.originalHash) fail('BACKUP_INVALID', 'Original IDE settings backup is missing or changed.');
  return { ...state, backup };
}
function stateBytes(state) {
  const { backup: _backup, ...saved } = state;
  return JSON.stringify(saved, null, 2) + '\n';
}
function current(info) {
  const bytes = read(info.settings);
  const source = bytes?.toString('utf8') ?? '{}\n';
  const entry = setting(source);
  if (entry && entry.value.kind !== 'string') fail('INVALID_SETTINGS', `${SETTING} must be a string.`);
  return { bytes, source, entry, endpoint: entry?.value.value };
}

export function configureIde(options = {}) {
  const info = inspectIde(options);
  const action = options.action || 'check';
  if (!['check', 'apply', 'restore', 'status'].includes(action)) fail('INVALID_ARGUMENT', 'Use check, apply, restore, status.');
  let endpoint = proxyEndpoint(options);
  let state = loadState(info);
  if (action !== 'apply' && options.port === undefined && state) endpoint = state.endpoint;
  let now = current(info);
  const summary = {
    action,
    resources: info.resources,
    settings: info.settings,
    version: info.version,
    ideVersion: info.ideVersion,
    endpoint,
    declaredBy: info.declaredBy,
  };
  const applied = state?.status !== 'restored' && !!state && now.endpoint === state.endpoint;
  if (action === 'check' || action === 'status') {
    return { ...summary, applied, status: applied ? 'configured' : state?.status === 'active' ? 'conflict' : 'unconfigured' };
  }

  const names = paths(info);
  noLinks(names.directory);
  fs.mkdirSync(names.directory, { recursive: true, mode: 0o700 });
  noLinks(names.lock);
  const lock = fs.openSync(names.lock, 'wx', 0o600);
  try {
    state = loadState(info);
    now = current(info);
    if (action === 'restore') {
      if (!state || state.status === 'restored') return { ...summary, applied: false, status: 'unchanged' };
      const original = state.backup;
      const exact = now.bytes && hash(now.bytes) === state.patchedHash;
      const originalEntry = setting(original.toString('utf8'));
      const rawValue = originalEntry ? original.toString('utf8').slice(originalEntry.value.start, originalEntry.value.end) : null;
      const restored = exact ? original : Buffer.from(editSetting(now.source, rawValue));
      if (exact && !state.originalExists) fs.unlinkSync(info.settings);
      else atomic(info.settings, restored);
      const launcherRestored = restoreHubLauncher(info, state, names);
      atomic(names.state, stateBytes({ ...state, status: 'restored' }));
      return { ...summary, applied: false, status: 'restored', launcherRestored };
    }

    if (state && state.status !== 'restored' && now.endpoint === endpoint) {
      const { launcherChanged, ...launcher } = syncHubLauncher(info, names);
      if (launcher.launcher) atomic(names.state, stateBytes({ ...state, ...launcher, status: 'active' }));
      return { ...summary, applied: true, status: launcherChanged ? 'updated' : 'unchanged', launcherPatched: Boolean(launcher.launcher) };
    }

    const original = state && state.status === 'prepared' ? state.backup : Buffer.from(now.source);
    const patched = Buffer.from(editSetting(now.source, JSON.stringify(endpoint)));
    const manifest = {
      schema: 1,
      status: 'prepared',
      settings: info.settings,
      resources: info.resources,
      originalExists: now.bytes !== null,
      originalHash: hash(original),
      patchedHash: hash(patched),
      endpoint,
      port: Number(new URL(endpoint).port),
      version: info.version,
    };
    const launcher = syncHubLauncher(info, names);
    const { launcherChanged, ...savedLauncher } = launcher;
    Object.assign(manifest, savedLauncher);
    try {
      atomic(names.backup, original);
      atomic(names.state, stateBytes(manifest));
      atomic(info.settings, patched);
      atomic(names.state, stateBytes({ ...manifest, status: 'active' }));
    } catch (error) {
      if (launcherChanged) restoreHubLauncher(info, manifest, names);
      throw error;
    }
    return { ...summary, applied: true, status: 'configured', launcherPatched: Boolean(launcher.launcher) };
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(names.lock);
  }
}

export function parseIdeArgs(argv) {
  const options = { action: argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'check' };
  const flags = { '--resources': 'resources', '--settings': 'settings', '--port': 'port' };
  if (!['check', 'apply', 'restore', 'status'].includes(options.action)) fail('INVALID_ARGUMENT', 'Use ide check|apply|restore|status.');
  for (let i = 0; i < argsLength(argv); i++) {
    if (!flags[argv[i]] || !argv[i + 1] || argv[i + 1].startsWith('--')) fail('INVALID_ARGUMENT', `Unknown argument: ${argv[i]}`);
    options[flags[argv[i]]] = argv[++i];
  }
  return options;
}
function argsLength(argv) {
  return argv.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(configureIde(parseIdeArgs(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
