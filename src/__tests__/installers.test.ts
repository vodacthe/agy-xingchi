import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as asar from '@electron/asar';
import { deploy, REQUIRED_BUILD_FILES, walk } from '../../scripts/deploy.mjs';
import { configureIde, inspectIde } from '../../scripts/ide.mjs';
import { applyCliEnv, restoreCliEnv, updateRcBlock } from '../../scripts/cli-env.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Desktop ASAR deployment and rollback', () => {
  it('lists every compiled dist/*.js module in REQUIRED_BUILD_FILES', () => {
    const distDir = fileURLToPath(new URL('../../dist', import.meta.url));
    const actualJs = walk(distDir)
      .filter(({ name, stat }) => stat.isFile() && name.endsWith('.js'))
      .map(({ name }) => name)
      .sort();
    expect([...REQUIRED_BUILD_FILES].sort()).toEqual(actualJs);
  });

  it('checks, applies, and restores a synthetic Antigravity Desktop app.asar cleanly', async () => {
    const root = mkTmp('agy-xc-desktop-');
    const resources = path.join(root, 'resources');
    const vendorSrc = path.join(root, 'vendor');
    const dist = path.join(root, 'dist');
    const stateHome = path.join(root, 'state');
    fs.mkdirSync(path.join(resources), { recursive: true });
    fs.mkdirSync(path.join(vendorSrc, 'dist'), { recursive: true });

    fs.writeFileSync(path.join(vendorSrc, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.39.0', main: 'dist/main.js' }));
    fs.writeFileSync(
      path.join(vendorSrc, 'dist/main.js'),
      "const electron_1 = require('electron');\nelectron_1.app.whenReady().then(() => {});\n",
    );
    fs.writeFileSync(
      path.join(vendorSrc, 'dist/languageServer.js'),
      "function startLanguageServer(a, b, options = {}) { return new Promise(() => { const args = ['--api_server_url', 'https://daily-cloudcode-pa.googleapis.com', '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com']; }); }\n",
    );
    fs.writeFileSync(path.join(vendorSrc, 'dist/preload.js'), 'window.vendorLoaded = true;\n');
    await asar.createPackage(vendorSrc, path.join(resources, 'app.asar'));

    for (const file of REQUIRED_BUILD_FILES) {
      const target = path.join(dist, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `// ${file}\n`);
    }

    const check = await deploy({ check: true, resources, dist, stateHome });
    expect(check.patched).toBe(false);
    expect(check.version).toBe('2.39.0');

    const apply = await deploy({ resources, dist, stateHome });
    expect(apply.action).toBe('apply');
    const patchedPreload = asar.extractFile(path.join(resources, 'app.asar'), path.normalize('dist/preload.js')).toString('utf8');
    expect(patchedPreload).toContain('agy-xingchi');
    const injectedFile = asar.extractFile(path.join(resources, 'app.asar'), path.normalize('dist/agyXingchi/xingchi.js')).toString('utf8');
    expect(injectedFile).toContain('xingchi.js');

    const restore = await deploy({ restore: true, resources, dist, stateHome });
    expect(restore.action).toBe('restore');
    const restoredPreload = asar.extractFile(path.join(resources, 'app.asar'), path.normalize('dist/preload.js')).toString('utf8');
    expect(restoredPreload).toBe('window.vendorLoaded = true;\n');
  });

  it('upgrades a Desktop installation patched by legacy antigravity-add-model using its verified backup', async () => {
    const { createHash } = await import('node:crypto');
    const root = mkTmp('agy-xc-legacy-');
    const resources = path.join(root, 'resources');
    const vendorSrc = path.join(root, 'vendor');
    const patchedSrc = path.join(root, 'patched-legacy');
    const dist = path.join(root, 'dist');
    const stateHome = path.join(root, 'state');
    const legacyStateHome = path.join(root, 'legacy-state');
    fs.mkdirSync(resources, { recursive: true });
    fs.mkdirSync(path.join(vendorSrc, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(patchedSrc, 'dist'), { recursive: true });

    fs.writeFileSync(path.join(vendorSrc, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.39.0', main: 'dist/main.js' }));
    fs.writeFileSync(path.join(vendorSrc, 'dist/main.js'), "const electron_1 = require('electron');\nelectron_1.app.whenReady().then(() => {});\n");
    fs.writeFileSync(
      path.join(vendorSrc, 'dist/languageServer.js'),
      "function startLanguageServer(a, b, options = {}) { return new Promise(() => { const args = ['--api_server_url', 'https://daily-cloudcode-pa.googleapis.com', '--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com']; }); }\n",
    );
    fs.writeFileSync(path.join(vendorSrc, 'dist/preload.js'), 'window.vendorLoaded = true;\n');

    fs.cpSync(vendorSrc, patchedSrc, { recursive: true });
    fs.writeFileSync(path.join(patchedSrc, 'dist/preload.js'), '/* antigravity-model-patch: vendor-runtime-v1 */\nwindow.vendorLoaded = true;\n');
    await asar.createPackage(patchedSrc, path.join(resources, 'app.asar'));

    const patchedHash = createHash('sha256').update(fs.readFileSync(path.join(resources, 'app.asar'))).digest('hex');
    const origArchiveDir = mkTmp('agy-xc-orig-');
    await asar.createPackage(vendorSrc, path.join(origArchiveDir, 'app.asar'));
    const originalHash = createHash('sha256').update(fs.readFileSync(path.join(origArchiveDir, 'app.asar'))).digest('hex');
    const original = { archive: originalHash, unpacked: null, binary: null };
    const patched = { archive: patchedHash, unpacked: null, binary: null };
    const bId = `v-2.39.0-${createHash('sha256').update(JSON.stringify(original)).digest('hex').slice(0, 16)}`;
    const deployKey = createHash('sha256').update(fs.realpathSync(resources)).digest('hex').slice(0, 16);
    const legacyDeployDir = path.join(legacyStateHome, 'deployments', deployKey);
    fs.mkdirSync(path.join(legacyDeployDir, 'backups', bId), { recursive: true });
    fs.copyFileSync(path.join(origArchiveDir, 'app.asar'), path.join(legacyDeployDir, 'backups', bId, 'app.asar'));
    fs.writeFileSync(path.join(legacyDeployDir, 'state.json'), JSON.stringify({ schema: 2, version: '2.39.0', backupId: bId, original, patched }));

    for (const file of REQUIRED_BUILD_FILES) {
      const target = path.join(dist, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `// ${file}\n`);
    }

    const upgraded = await deploy({ resources, dist, stateHome, legacyStateHome });
    expect(upgraded.action).toBe('apply');
    const preload = asar.extractFile(path.join(resources, 'app.asar'), path.normalize('dist/preload.js')).toString('utf8');
    expect(preload).toContain('agy-xingchi');
  });
});

describe('Antigravity IDE 2.8.0 hub adapter', () => {
  it('inspects, configures, updates hub launcher, and restores clean state', () => {
    const root = mkTmp('agy-xc-ide-');
    const resources = path.join(root, 'resources');
    const app = path.join(resources, 'app');
    const agyExt = path.join(app, 'extensions', 'agy');
    const launcher = path.join(agyExt, 'vscode', 'extension.js');
    const settings = path.join(root, 'User', 'settings.json');
    fs.mkdirSync(path.join(app, 'out'), { recursive: true });
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.mkdirSync(path.dirname(settings), { recursive: true });

    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ version: '1.107.0', main: './out/main.js' }));
    fs.writeFileSync(
      path.join(app, 'product.json'),
      JSON.stringify({ nameShort: 'Antigravity IDE', applicationName: 'antigravity-ide', ideVersion: '2.8.0', commit: '8dc5315afe097a21a6cb38dda76edc0835dfabfa' }),
    );
    fs.writeFileSync(
      path.join(app, 'out', 'main.js'),
      'cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl");this.makePostRequest("v1internal:fetchAvailableModels",x);',
    );
    fs.writeFileSync(path.join(agyExt, 'package.json'), JSON.stringify({ name: 'google-antigravity', publisher: 'google', main: './dist/extension.js' }));
    const origLauncher =
      'const a=["--hub","--app_data_dir=antigravity"];c={...c,AGY_ENABLE_HUB:"1",ANTIGRAVITY_VSCODE_HOST:"1",ANTIGRAVITY_AUTH_SUCCESS_APP:n.env.uriScheme||"vscode"};';
    fs.writeFileSync(launcher, origLauncher);
    fs.writeFileSync(settings, '{"editor.fontSize": 14}\n');

    const inspected = inspectIde({ resources, settings });
    expect(inspected.declaredBy).toBe('core:antigravity-ide-hub');

    const applied = configureIde({ action: 'apply', resources, settings, port: 50999 });
    expect(applied.applied).toBe(true);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))['jetski.cloudCodeUrl']).toBe('http://127.0.0.1:50999');
    expect(fs.readFileSync(launcher, 'utf8')).toContain('agyCloudCodeUrl');

    const restored = configureIde({ action: 'restore', resources, settings });
    expect(restored.status).toBe('restored');
    expect(fs.readFileSync(launcher, 'utf8')).toBe(origLauncher);
    expect(JSON.parse(fs.readFileSync(settings, 'utf8'))['jetski.cloudCodeUrl']).toBeUndefined();
  });
});

describe('agy CLI env installer', () => {
  it('updates and cleans POSIX shell profiles idempotently', () => {
    const dir = mkTmp('agy-xc-cli-');
    const rc = path.join(dir, '.bashrc');
    fs.writeFileSync(rc, 'export PATH="$HOME/bin:$PATH"\n');

    applyCliEnv({ platform: 'linux', port: 50999, rcFiles: [rc], env: {} });
    applyCliEnv({ platform: 'linux', port: 50999, rcFiles: [rc], env: {} });
    const first = fs.readFileSync(rc, 'utf8');
    expect(first.match(/export CLOUD_CODE_URL=/g)).toHaveLength(1);
    expect(first).toContain('http://127.0.0.1:50999');

    restoreCliEnv({ platform: 'linux', rcFiles: [rc], env: {} });
    expect(fs.readFileSync(rc, 'utf8')).toBe('export PATH="$HOME/bin:$PATH"\n');
    expect(updateRcBlock('hello\n', null)).toBe('hello\n');
  });

  it('clears legacy loopback Windows CLOUD_CODE_URL without touching non-loopback custom URLs', () => {
    const writes: string[] = [];
    const env: Record<string, string> = { CLOUD_CODE_URL: 'http://127.0.0.1:50999' };
    const cleared = applyCliEnv({
      platform: 'win32',
      port: 50999,
      getWinUserEnv: () => 'http://127.0.0.1:50999',
      setWinUserEnv: (val) => writes.push(val),
      env,
    });
    expect(cleared).toMatchObject({
      configured: true,
      endpoint: 'http://127.0.0.1:50999',
      method: 'launcher',
      clearedLegacyGlobalEnv: true,
    });
    expect(writes).toEqual(['']);
    expect(env.CLOUD_CODE_URL).toBeUndefined();

    const customWrites: string[] = [];
    const customEnv: Record<string, string> = { CLOUD_CODE_URL: 'https://custom.example' };
    const kept = applyCliEnv({
      platform: 'win32',
      port: 50999,
      getWinUserEnv: () => 'https://custom.example',
      setWinUserEnv: (val) => customWrites.push(val),
      env: customEnv,
    });
    expect(kept).toMatchObject({ method: 'launcher', clearedLegacyGlobalEnv: false });
    expect(customWrites).toEqual([]);
    expect(customEnv.CLOUD_CODE_URL).toBe('https://custom.example');
  });
});
