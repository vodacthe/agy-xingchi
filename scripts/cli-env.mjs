#!/usr/bin/env node
/** Configure CLOUD_CODE_URL for Antigravity CLI (`agy`) cleanly across Windows, macOS, and Linux. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const START_MARKER = '# >>> agy-xingchi >>>';
const END_MARKER = '# <<< agy-xingchi <<<';

export function endpointForPort(port = 50999) {
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) throw new Error('Port must be 1024–65535');
  return `http://127.0.0.1:${num}`;
}

export function findAgyBinary(platform = process.platform, env = process.env, home = os.homedir()) {
  const cmd = platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, ['agy'], { encoding: 'utf8', env, windowsHide: true });
  if (res.status === 0 && res.stdout.trim()) {
    return res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  const candidates =
    platform === 'win32'
      ? [path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')]
      : [
          path.join(home, '.local', 'bin', 'agy'),
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy',
        ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function defaultRcFiles(home = os.homedir(), env = process.env) {
  const shell = path.basename(env.SHELL || '');
  const list = [];
  if (shell === 'zsh' || fs.existsSync(path.join(home, '.zshrc'))) list.push(path.join(home, '.zshrc'));
  if (shell === 'bash' || fs.existsSync(path.join(home, '.bashrc'))) list.push(path.join(home, '.bashrc'));
  if (list.length === 0) list.push(path.join(home, '.profile'));
  return [...new Set(list)];
}

export function updateRcBlock(content, endpoint) {
  const escapedStart = START_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\n?${escapedStart}[\\s\\S]*?${escapedEnd}\\n?`, 'g');
  const stripped = content.replace(pattern, '\n').replace(/\n{3,}/g, '\n\n');
  if (!endpoint) return stripped.trimEnd() ? `${stripped.trimEnd()}\n` : '';
  const block = `${START_MARKER}\nexport CLOUD_CODE_URL="${endpoint}"\n${END_MARKER}\n`;
  const base = stripped.trimEnd();
  return base ? `${base}\n\n${block}` : block;
}

function winUserEnv(name, value = null) {
  if (value === null) {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `[Environment]::GetEnvironmentVariable('${name}', 'User')`],
      { encoding: 'utf8', windowsHide: true },
    );
    return out.trim() || null;
  }
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `[Environment]::SetEnvironmentVariable('${name}', $env:AGY_XC_VAL, 'User')`,
    ],
    { env: { ...process.env, AGY_XC_VAL: value }, windowsHide: true },
  );
  return value;
}

const isLoopbackUrl = (value) =>
  typeof value === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/i.test(value.trim());

export function applyCliEnv(options = {}) {
  const platform = options.platform || process.platform;
  const endpoint = endpointForPort(options.port || 50999);
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  if (platform === 'win32') {
    const getter = options.getWinUserEnv || (() => winUserEnv('CLOUD_CODE_URL'));
    const setter = options.setWinUserEnv || ((val) => winUserEnv('CLOUD_CODE_URL', val));
    const current = getter();
    let cleared = false;
    if (isLoopbackUrl(current)) {
      setter('');
      cleared = true;
    }
    if (options.env !== null && isLoopbackUrl(env.CLOUD_CODE_URL)) {
      delete env.CLOUD_CODE_URL;
    }
    return {
      configured: true,
      endpoint,
      method: 'launcher',
      command: 'agy-xingchi cli',
      clearedLegacyGlobalEnv: cleared,
      agyPath: findAgyBinary(platform, env, home),
    };
  }
  const targets = options.rcFiles || defaultRcFiles(home, env);
  for (const file of targets) {
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const updated = updateRcBlock(existing, endpoint);
    fs.writeFileSync(file, updated, 'utf8');
  }
  if (options.env !== null) env.CLOUD_CODE_URL = endpoint;
  return { configured: true, endpoint, method: 'shell-rc', files: targets, agyPath: findAgyBinary(platform, env, home) };
}

export function restoreCliEnv(options = {}) {
  const platform = options.platform || process.platform;
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  if (platform === 'win32') {
    const getter = options.getWinUserEnv || (() => winUserEnv('CLOUD_CODE_URL'));
    const setter = options.setWinUserEnv || ((val) => winUserEnv('CLOUD_CODE_URL', val));
    const current = getter();
    if (options.force || isLoopbackUrl(current)) setter('');
    if (options.env !== null && (options.force || isLoopbackUrl(env.CLOUD_CODE_URL))) delete env.CLOUD_CODE_URL;
    return { configured: false, method: 'windows-user-env' };
  }
  const targets = options.rcFiles || defaultRcFiles(home, env);
  for (const file of targets) {
    if (!fs.existsSync(file)) continue;
    const updated = updateRcBlock(fs.readFileSync(file, 'utf8'), null);
    fs.writeFileSync(file, updated, 'utf8');
  }
  delete env.CLOUD_CODE_URL;
  return { configured: false, method: 'shell-rc', files: targets };
}

export function statusCliEnv(options = {}) {
  const platform = options.platform || process.platform;
  const home = options.home || os.homedir();
  const env = options.env || process.env;
  const agyPath = findAgyBinary(platform, env, home);
  if (platform === 'win32') {
    const getter = options.getWinUserEnv || (() => winUserEnv('CLOUD_CODE_URL'));
    const userVal = getter();
    return {
      configured: true,
      endpoint: endpointForPort(options.port || 50999),
      method: 'launcher',
      command: 'agy-xingchi cli',
      agyPath,
      ...(userVal ? { legacyGlobalEnv: userVal } : {}),
    };
  }
  const targets = options.rcFiles || defaultRcFiles(home, env);
  for (const file of targets) {
    if (!fs.existsSync(file)) continue;
    const match = fs.readFileSync(file, 'utf8').match(/export CLOUD_CODE_URL="([^"]+)"/);
    if (match) return { configured: true, endpoint: match[1], file, agyPath };
  }
  return { configured: Boolean(env.CLOUD_CODE_URL), endpoint: env.CLOUD_CODE_URL || null, agyPath };
}
