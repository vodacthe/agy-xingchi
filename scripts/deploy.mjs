#!/usr/bin/env node
// Transactional Antigravity Desktop ASAR patcher for agy-xingchi.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as asar from '@electron/asar';
import { planRuntimePatch } from './runtime-patch.mjs';
import { planLanguageServerBinary } from './language-server-binary-patch.mjs';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_HOME_ENV = 'AGY_XINGCHI_STATE_DIR';
const HASH = /^[a-f0-9]{64}$/;

export const REQUIRED_BUILD_FILES = [
  'logger.js',
  'xingchi.js',
  'beeknoee.js',
  'providers.js',
  'cryptoStore.js',
  'modelStore.js',
  'schemaValidator.js',
  'modelIdentity.js',
  'diagnostics.js',
  'chatContext.js',
  'generationProbe.js',
  'modelManagement.js',
  'modelActions.js',
  'customIpc.js',
  'desktop.js',
  'customPreload.js',
  'contextUsagePreload.js',
  'standaloneService.js',
  'proxy.js',
  'proxy/artifactMetadata.js',
  'proxy/circuitBreaker.js',
  'proxy/cloudCodeRouting.js',
  'proxy/customRequest.js',
  'proxy/listen.js',
  'proxy/loopbackSecurity.js',
  'proxy/modelCatalog.js',
  'proxy/modelUtils.js',
  'proxy/nativeSubagentResponse.js',
  'proxy/reasoningReplay.js',
  'proxy/registry.js',
  'proxy/requestOptions.js',
  'proxy/shared.js',
  'proxy/subagentModels.js',
  'proxy/subagentRouting.js',
  'proxy/turnCompaction.js',
  'proxy/translators/anthropic.js',
  'proxy/translators/images.js',
  'proxy/translators/openai.js',
  'proxy/translators/responses.js',
  'proxy/translators/utils.js',
];

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  throw error;
}
function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
function extractFile(archive, name) {
  return asar.extractFile(archive, path.normalize(name));
}
function assertInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('UNSAFE_PATH', `Path is outside the expected directory: ${target}`);
  }
}
function assertNoLinks(root, target) {
  assertInside(root, target);
  let current = path.resolve(root);
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    if (exists(current) && fs.lstatSync(current).isSymbolicLink()) {
      fail('UNSAFE_PATH', `Refusing a symlink in an installation path: ${current}`);
    }
  }
}
function removeOwned(root, target) {
  assertNoLinks(root, target);
  fs.rmSync(target, { recursive: true, force: true });
}
function hashFile(filename) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filename, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}
export function walk(root, relative = '') {
  const result = [];
  for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
    const item = relative ? `${relative}/${name}` : name;
    const stat = fs.lstatSync(path.join(root, item));
    result.push({ name: item, stat });
    if (stat.isDirectory()) result.push(...walk(root, item));
  }
  return result;
}
function hashDirectory(directory) {
  if (!exists(directory)) return null;
  const canonicalDirectory = fs.realpathSync(directory);
  const hash = createHash('sha256');
  for (const { name, stat } of walk(directory)) {
    const filename = path.join(directory, name);
    const kind = stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file';
    if (kind === 'link') {
      const link = fs.readlinkSync(filename);
      if (path.isAbsolute(link)) fail('UNSAFE_PATH', `Unpacked absolute links cannot be relocated safely: ${filename}`);
      assertInside(directory, path.resolve(path.dirname(filename), link));
      assertInside(canonicalDirectory, fs.realpathSync(filename));
      hash.update(JSON.stringify([name, kind, link]));
    } else if (kind === 'file') {
      if (!stat.isFile()) fail('UNSUPPORTED_FILE', `Unsupported file: ${filename}`);
      hash.update(JSON.stringify([name, kind, stat.mode & 0o777, hashFile(filename)]));
    } else hash.update(JSON.stringify([name, kind, stat.mode & 0o777]));
  }
  return hash.digest('hex');
}
function locations(resources) {
  return {
    archive: path.join(resources, 'app.asar'),
    unpacked: path.join(resources, 'app.asar.unpacked'),
    binary: path.join(resources, 'bin', 'language_server.exe'),
  };
}
export function fingerprint(resources) {
  const files = locations(resources);
  for (const filename of Object.values(files)) assertNoLinks(resources, filename);
  return {
    archive: hashFile(files.archive),
    unpacked: hashDirectory(files.unpacked),
    binary: exists(files.binary) ? hashFile(files.binary) : null,
  };
}
function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function backupId(version, original) {
  const slug =
    String(version)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 50) || 'unknown';
  const hash = createHash('sha256').update(JSON.stringify(original)).digest('hex');
  return `v-${slug}-${hash.slice(0, 16)}`;
}
function namedStateHome(name, options = {}) {
  const home = os.homedir();
  if ((options.platform || process.platform) === 'win32') {
    const localAppData = (options.env || process.env).LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(localAppData, name);
  }
  if ((options.platform || process.platform) === 'darwin') {
    return path.join(home, 'Library', 'Application Support', name);
  }
  return path.join((options.env || process.env).XDG_STATE_HOME || path.join(home, '.local', 'state'), name);
}
function stateHome(options = {}) {
  if (options.stateHome) return path.resolve(options.stateHome);
  if (process.env[STATE_HOME_ENV]) return path.resolve(process.env[STATE_HOME_ENV]);
  return namedStateHome('agy-xingchi', options);
}
function legacyStateHome(options = {}) {
  if (options.legacyStateHome) return path.resolve(options.legacyStateHome);
  if (options.stateHome || process.env[STATE_HOME_ENV]) return null;
  return namedStateHome('antigravity-add-model', options);
}
export function stateDirectory(resources, options = {}, root = stateHome(options)) {
  const canonical = exists(resources) ? fs.realpathSync(resources) : path.resolve(resources);
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return path.join(root, 'deployments', key);
}
export function resolveResources(input, platform = process.platform, env = process.env) {
  const candidates = input
    ? [path.resolve(input), path.resolve(input, 'Contents', 'Resources'), path.resolve(input, 'resources')]
    : platform === 'darwin'
      ? [
          '/Applications/Antigravity.app/Contents/Resources',
          path.join(os.homedir(), 'Applications/Antigravity.app/Contents/Resources'),
        ]
      : platform === 'win32'
        ? [path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs/antigravity/resources')]
        : [
            path.join(os.homedir(), '.local/share/Programs/antigravity/resources'),
            '/opt/antigravity/resources',
            '/usr/lib/antigravity/resources',
            '/usr/local/lib/antigravity/resources',
          ];
  for (const candidate of candidates) {
    if (exists(path.join(candidate, 'app.asar'))) return fs.realpathSync(candidate);
  }
  fail('APP_NOT_FOUND', `No Antigravity Desktop app.asar found. Checked: ${candidates.join(', ')}`);
}
function archiveEntries(archive) {
  asar.uncache(archive);
  return asar.listPackage(archive).map((item) => {
    const name = item.replaceAll('\\', '/').replace(/^\//, '');
    if (!name || name.split('/').some((part) => !part || part === '..' || part === '.') || /[:\0]/.test(name)) {
      fail('UNSAFE_ARCHIVE', `Invalid archive member: ${name}`);
    }
    const entry = asar.statFile(archive, path.normalize(name), false);
    if ('link' in entry) {
      if (path.posix.isAbsolute(entry.link) || entry.link.split(/[\\/]/).includes('..')) {
        fail('UNSAFE_ARCHIVE', `Archive link escapes the package: ${name}`);
      }
      if (name === 'dist' || name.startsWith('dist/')) fail('UNSUPPORTED_LAYOUT', `Patch destination is a link: ${name}`);
    }
    return { name, entry };
  });
}
function inspectArchive(archive) {
  const entries = archiveEntries(archive);
  let pkg;
  try {
    pkg = JSON.parse(extractFile(archive, 'package.json').toString());
  } catch {
    fail('UNSUPPORTED_LAYOUT', 'The installed archive has no readable package.json.');
  }
  const main = String(pkg.main || '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (main !== 'dist/main.js' || !entries.some(({ name, entry }) => name === 'dist/preload.js' && !('files' in entry))) {
    fail('UNSUPPORTED_LAYOUT', 'Expected Antigravity Desktop package main=dist/main.js and dist/preload.js.');
  }
  extractFile(archive, 'dist/main.js');
  return { version: String(pkg.version || 'unknown'), entries };
}
function readStateAt(root, directory) {
  const filename = path.join(directory, 'state.json');
  assertNoLinks(root, filename);
  if (!exists(filename)) return null;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch {
    fail('INVALID_STATE', `Cannot read ${filename}; the app was not changed.`);
  }
  const validSnapshot = (value) =>
    value &&
    HASH.test(value.archive) &&
    (value.unpacked === null || HASH.test(value.unpacked)) &&
    (value.binary === null || HASH.test(value.binary));
  if (
    state.schema !== 2 ||
    typeof state.version !== 'string' ||
    !validSnapshot(state.original) ||
    !validSnapshot(state.patched) ||
    state.backupId !== backupId(state.version, state.original)
  ) {
    fail('INVALID_STATE', 'Patch state failed validation.');
  }
  return { ...state, location: { root, directory } };
}
function readState(resources, options = {}) {
  const primaryRoot = stateHome(options);
  const primary = readStateAt(primaryRoot, stateDirectory(resources, options, primaryRoot));
  if (primary) return primary;
  const legacyRoot = legacyStateHome(options);
  if (!legacyRoot || !exists(legacyRoot)) return null;
  return readStateAt(legacyRoot, stateDirectory(resources, options, legacyRoot));
}
function verifyBackup(state) {
  const backup = path.join(state.location.directory, 'backups', state.backupId);
  assertNoLinks(state.location.root, backup);
  if (!exists(locations(backup).archive) || !equal(fingerprint(backup), state.original)) {
    fail('BACKUP_INVALID', `Saved backup failed SHA-256 verification: ${backup}`);
  }
  return backup;
}
function copyIfPresent(source, destination) {
  if (exists(source)) {
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  }
}
function copyInstallation(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const from = locations(source);
  const to = locations(destination);
  for (const key of Object.keys(from)) copyIfPresent(from[key], to[key]);
}
function binaryPlan(resources, requested) {
  const binary = locations(resources).binary;
  return planLanguageServerBinary(exists(binary) ? fs.readFileSync(binary) : null, requested);
}

export function preflight(options = {}) {
  const resources = resolveResources(options.resources, options.platform, options.env);
  if (exists(path.join(resources, 'app', 'out'))) {
    fail('NOT_SUPPORTED', 'This target is Antigravity IDE (app/out), use ide installer instead.');
  }
  const files = locations(resources);
  for (const filename of Object.values(files)) assertNoLinks(resources, filename);
  let info = inspectArchive(files.archive);
  const state = readState(resources, options);
  const current = fingerprint(resources);
  const dist = path.resolve(options.dist || path.join(PROJECT, 'dist'));
  let vendorFiles = files;
  let runtimePatch;
  if (!options.restore) {
    for (const item of REQUIRED_BUILD_FILES) {
      const filename = path.join(dist, item);
      if (!exists(filename) || !fs.statSync(filename).isFile() || fs.statSync(filename).size === 0) {
        fail('BUILD_MISSING', `Missing compiled build file ${filename}. Run npm run build first.`);
      }
    }
    if (walk(dist).some(({ stat }) => stat.isSymbolicLink())) fail('UNSAFE_BUILD', 'Compiled dist must not contain symlinks.');
    if (state && equal(state.patched, current)) {
      vendorFiles = locations(verifyBackup(state));
      info = inspectArchive(vendorFiles.archive);
    }
    runtimePatch = planRuntimePatch(
      (name) => extractFile(vendorFiles.archive, name),
      (name) => fs.readFileSync(path.join(dist, name)),
      options.userDataDir,
    );
  }
  const plan = options.restore ? null : binaryPlan(resources, options.patchLanguageServer);
  if (options.restore && (!state || !equal(state.patched, current))) {
    fail('RESTORE_REFUSED', 'Current Desktop app does not match this installer’s patched archive.');
  }
  return { resources, files, ...info, state, current, dist, plan, vendorFiles, runtimePatch };
}

export async function packPreservingUnpacked(source, candidate, originalEntries) {
  const original = new Map(originalEntries.map(({ name, entry }) => [name, entry]));
  const streams = walk(source).map(({ name, stat }) => {
    const before = original.get(name);
    let unpacked = Boolean(before?.unpacked);
    for (let ancestor = path.posix.dirname(name); !unpacked && ancestor !== '.'; ancestor = path.posix.dirname(ancestor)) {
      unpacked = Boolean(original.get(ancestor)?.unpacked);
    }
    if (stat.isDirectory()) return { type: 'directory', path: name, unpacked };
    const streamGenerator = () => fs.createReadStream(path.join(source, name));
    if (before && 'link' in before) {
      return {
        type: 'link',
        path: name,
        unpacked,
        stat,
        streamGenerator,
        symlink: path.posix.relative(path.posix.dirname(name), before.link.replaceAll('\\', '/')),
      };
    }
    if (stat.isSymbolicLink()) {
      return { type: 'link', path: name, unpacked, stat, streamGenerator, symlink: fs.readlinkSync(path.join(source, name)) };
    }
    return { type: 'file', path: name, unpacked, stat, streamGenerator };
  });
  await asar.createPackageFromStreams(candidate, streams);
}

function copyMissingUnpacked(source, destination) {
  if (!exists(source)) return;
  fs.mkdirSync(destination, { recursive: true });
  for (const { name, stat } of walk(source)) {
    const target = path.join(destination, name);
    if (exists(target)) continue;
    assertNoLinks(destination, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (stat.isDirectory()) fs.mkdirSync(target, { mode: stat.mode & 0o777 });
    else if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(path.join(source, name)), target);
    else {
      fs.copyFileSync(path.join(source, name), target);
      fs.chmodSync(target, stat.mode & 0o777);
    }
  }
}

async function packCandidate(source, candidate, entries) {
  const plan = path.join(path.dirname(source), 'unpacked-plan.json');
  fs.writeFileSync(plan, JSON.stringify(entries));
  const script = `import fs from 'node:fs'; import {packPreservingUnpacked} from ${JSON.stringify(import.meta.url)}; await packPreservingUnpacked(process.argv[1], process.argv[2], JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script, source, candidate, plan], {
    cwd: source,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

function verifyArchiveIntegrity(archive) {
  for (const { name, entry } of archiveEntries(archive)) {
    if ('files' in entry || 'link' in entry) continue;
    const bytes = extractFile(archive, name);
    if (bytes.length !== entry.size || entry.integrity?.hash !== createHash('sha256').update(bytes).digest('hex')) {
      fail('PACK_INVALID', `Archive integrity validation failed: ${name}`);
    }
  }
}

function swapTransaction(resources, staging, replacements, rename = fs.renameSync) {
  const steps = [];
  try {
    for (let index = 0; index < replacements.length; index++) {
      const { target, candidate, root = resources } = replacements[index];
      assertNoLinks(root, target);
      const previous = replacements[index].previous || path.join(staging, `rollback-${index}`);
      const step = { target, previous, root, moved: false, installed: false };
      steps.push(step);
      if (exists(target)) {
        rename(target, previous);
        step.moved = true;
      }
      if (candidate && exists(candidate)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        rename(candidate, target);
        step.installed = true;
      }
    }
  } catch (error) {
    try {
      for (const step of steps.reverse()) {
        if (step.installed) removeOwned(step.root, step.target);
        if (step.moved) fs.renameSync(step.previous, step.target);
      }
    } catch (rollbackError) {
      const failure = new Error(`ROLLBACK_REQUIRED: ${rollbackError.message}. Initial error: ${error.message}`);
      failure.keepStaging = true;
      throw failure;
    }
    throw error;
  }
}

export async function deploy(options = {}, operations = {}) {
  const info = preflight(options);
  if (options.check) {
    return {
      action: 'check',
      resources: info.resources,
      version: info.version,
      patched: Boolean(info.state && equal(info.state.patched, info.current)),
      binaryMode: info.plan?.mode,
    };
  }
  const { resources, files, state, current } = info;
  const home = stateHome(options);
  const meta = stateDirectory(resources, options);
  fs.mkdirSync(home, { recursive: true });
  assertNoLinks(home, meta);
  fs.mkdirSync(meta, { recursive: true });
  const lock = path.join(meta, 'deploy.lock');
  let lockFd;
  try {
    lockFd = fs.openSync(lock, 'wx');
  } catch {
    fail('DEPLOY_LOCKED', `Another deployment owns ${lock}.`);
  }
  fs.writeFileSync(lockFd, `pid=${process.pid}\n`);
  let staging;
  let keepStaging = false;
  let originalBackup;
  let succeeded = false;
  let nextState = null;
  const previousState = path.join(meta, 'previous-state.json');
  const stateCandidate = path.join(meta, 'next-state.json');
  try {
    if (!equal(fingerprint(resources), current)) fail('APP_CHANGED', 'Antigravity Desktop changed during preflight.');
    staging = fs.mkdtempSync(path.join(resources, '.agy-xingchi-patch-'));
    const candidateRoot = path.join(staging, 'candidate');
    const candidate = locations(candidateRoot);
    fs.mkdirSync(candidateRoot);
    if (options.restore) {
      originalBackup = verifyBackup(state);
      copyInstallation(originalBackup, candidateRoot);
      if (!equal(fingerprint(candidateRoot), state.original)) fail('BACKUP_INVALID', 'Restore backup mismatch.');
    } else {
      const source = path.join(staging, 'source');
      asar.extractAll(info.vendorFiles.archive, source);
      for (const file of REQUIRED_BUILD_FILES) {
        const target = path.join(source, 'dist', 'agyXingchi', file);
        assertNoLinks(source, target);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.join(info.dist, file), target);
      }
      for (const [name, contents] of info.runtimePatch) {
        const target = path.join(source, name);
        assertNoLinks(source, target);
        fs.writeFileSync(target, contents);
      }
      const marker = path.join(source, 'antigravity-proxy.json');
      if (info.plan.mode === 'fixed') fs.writeFileSync(marker, JSON.stringify({ requiredPort: 50999 }) + '\n');
      if (info.plan.mode === 'dynamic' && exists(marker)) removeOwned(source, marker);
      await (operations.pack || packCandidate)(source, candidate.archive, info.entries);
      copyMissingUnpacked(info.vendorFiles.unpacked, candidate.unpacked);
      fs.chmodSync(candidate.archive, fs.statSync(files.archive).mode & 0o777);
      inspectArchive(candidate.archive);
      verifyArchiveIntegrity(candidate.archive);
      copyIfPresent(files.binary, candidate.binary);
      if (info.plan.bytes) {
        fs.writeFileSync(candidate.binary, info.plan.bytes);
        fs.chmodSync(candidate.binary, fs.statSync(files.binary).mode & 0o777);
      }
      const repeated = state && equal(state.patched, current);
      const original = repeated ? state.original : current;
      const version = repeated ? state.version : info.version;
      nextState = {
        schema: 2,
        version,
        backupId: backupId(version, original),
        original,
        patched: fingerprint(candidateRoot),
      };
      originalBackup = path.join(meta, 'backups', nextState.backupId);
      assertNoLinks(home, originalBackup);
      if (exists(originalBackup)) verifyBackup({ ...nextState, location: { root: home, directory: meta } });
      else {
        const from = repeated ? verifyBackup(state) : resources;
        const backupCandidate = fs.mkdtempSync(path.join(meta, 'incoming-'));
        try {
          copyInstallation(from, backupCandidate);
          if (!equal(fingerprint(backupCandidate), original)) fail('APP_CHANGED', 'App changed during backup creation.');
          fs.mkdirSync(path.dirname(originalBackup), { recursive: true });
          fs.renameSync(backupCandidate, originalBackup);
        } finally {
          removeOwned(home, backupCandidate);
        }
      }
    }
    const stateTarget = path.join(meta, 'state.json');
    removeOwned(home, stateCandidate);
    removeOwned(home, previousState);
    if (nextState) fs.writeFileSync(stateCandidate, JSON.stringify(nextState, null, 2) + '\n');
    const replacements = [
      { target: files.archive, candidate: candidate.archive },
      { target: files.unpacked, candidate: candidate.unpacked },
    ];
    if (options.restore || info.plan?.bytes) replacements.push({ target: files.binary, candidate: candidate.binary });
    replacements.push({ target: stateTarget, candidate: nextState ? stateCandidate : null, root: home, previous: previousState });
    swapTransaction(resources, staging, replacements, operations.rename);
    asar.uncache(files.archive);
    succeeded = true;
    return { action: options.restore ? 'restore' : 'apply', resources, version: info.version, binaryMode: info.plan?.mode };
  } catch (error) {
    keepStaging = Boolean(error.keepStaging);
    throw error;
  } finally {
    fs.closeSync(lockFd);
    if (staging && !keepStaging) removeOwned(resources, staging);
    if (!keepStaging) removeOwned(home, lock);
    if (succeeded) {
      if (!nextState) removeOwned(home, meta);
      else {
        removeOwned(home, previousState);
        const backups = path.join(meta, 'backups');
        for (const name of exists(backups) ? fs.readdirSync(backups) : []) {
          if (name !== nextState.backupId) removeOwned(home, path.join(backups, name));
        }
      }
    } else if (!keepStaging) {
      removeOwned(home, stateCandidate);
      if (exists(meta) && fs.readdirSync(meta).length === 0) fs.rmdirSync(meta);
    }
  }
}

export function isDesktopRunning(platform = process.platform) {
  if (platform !== 'win32') return false;
  try {
    const out = promisify ? null : null;
    // Synchronous check via tasklist in callers if needed.
    return Boolean(out);
  } catch {
    return false;
  }
}

export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--resources') {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) fail('USAGE', '--resources requires a path.');
      options.resources = argv[++index];
    } else if (arg === '--check') options.check = true;
    else if (arg === '--restore') options.restore = true;
    else if (arg === '--patch-language-server') options.patchLanguageServer = true;
    else fail('USAGE', `Unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await deploy(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
