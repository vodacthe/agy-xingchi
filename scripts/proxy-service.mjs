#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseServiceOptions(args) {
  const options = {
    command: args[0] || 'status',
    port: 50999,
    dataDirectory: path.join(os.homedir(), '.gemini', 'antigravity'),
  };
  if (!['start', 'stop', 'status', 'run'].includes(options.command)) {
    throw new Error('Use start, stop, status or run');
  }
  for (let i = 1; i < args.length; i++) {
    if (['--port', '--data-dir'].includes(args[i]) && args[i + 1]) {
      const flag = args[i++];
      if (flag === '--port') options.port = Number(args[i]);
      else options.dataDirectory = path.resolve(args[i]);
    } else {
      throw new Error(`Unknown or incomplete option: ${args[i]}`);
    }
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error('Port must be 1–65535');
  }
  return options;
}

function files(options) {
  const directory = path.join(options.dataDirectory, '.agy-xingchi-proxy');
  for (const target of [options.dataDirectory, directory]) {
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
      throw new Error(`Refusing linked service directory: ${target}`);
    }
  }
  return {
    directory,
    state: path.join(directory, 'state.json'),
    lock: path.join(directory, 'start.lock'),
    log: path.join(directory, 'service.log'),
  };
}

function readState(options) {
  const { state } = files(options);
  try {
    if (fs.lstatSync(state).isSymbolicLink()) throw new Error('Refusing linked service state');
    if (fs.statSync(state).size > 8192) throw new Error('Oversized service state');
    const value = JSON.parse(fs.readFileSync(state, 'utf8'));
    if (
      value?.version !== 1 ||
      !/^[a-f0-9]{64}$/.test(value.token) ||
      !/^[a-f0-9-]{36}$/.test(value.instance) ||
      !Number.isInteger(value.port) ||
      !Number.isInteger(value.pid)
    ) {
      throw new Error('Invalid service state');
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function probeHttp(port, route, headers = {}, method = 'GET') {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: route, method, headers, timeout: 1000 },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > 8192) req.destroy();
        });
        res.on('end', () => {
          try {
            resolve(res.statusCode === 200 ? JSON.parse(data) : null);
          } catch {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

function request(state, route, method = 'GET') {
  return probeHttp(state.port, `/_addon/${route}`, { Authorization: `Bearer ${state.token}` }, method);
}

async function health(state) {
  if (!state) return false;
  const value = await request(state, 'health');
  return (
    value?.service === 'agy-xingchi-proxy' &&
    value.instance === state.instance &&
    value.pid === state.pid &&
    value.port === state.port
  );
}

async function externalProxyHealthy(port) {
  const value = await probeHttp(port, '/health');
  return value?.status === 'ok' && Number(value?.port) === port;
}

function processMayBeAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function acquireLock(options, name = 'start.lock') {
  const p = files(options);
  p.lock = path.join(p.directory, name);
  fs.mkdirSync(p.directory, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(p.lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(fs.readFileSync(p.lock, 'utf8'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') alive = false;
    }
    if (alive) throw new Error('Another service start is in progress');
    fs.unlinkSync(p.lock);
    fs.writeFileSync(p.lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  }
  return () => {
    if (fs.existsSync(p.lock) && fs.readFileSync(p.lock, 'utf8') === String(process.pid)) fs.unlinkSync(p.lock);
  };
}

export async function serviceCommand(options) {
  const initial = readState(options);
  if (options.command === 'status') {
    if (await health(initial)) {
      return { status: 'running', endpoint: `http://127.0.0.1:${initial.port}`, port: initial.port, pid: initial.pid };
    }
    if (await externalProxyHealthy(options.port)) {
      return {
        status: 'running',
        endpoint: `http://127.0.0.1:${options.port}`,
        port: options.port,
        externalDesktopProxy: true,
      };
    }
    return { status: 'stopped', port: options.port };
  }

  if (options.command === 'stop') {
    if (!initial || !processMayBeAlive(initial.pid) || !(await health(initial))) {
      return { status: 'stopped', message: 'No owned proxy service is running' };
    }
    const stopped = await request(initial, 'stop', 'POST');
    if (!stopped?.success) throw new Error('Proxy did not accept shutdown');
    for (let i = 0; i < 60; i++) {
      if (!processMayBeAlive(initial.pid)) return { status: 'stopped' };
      await sleep(100);
    }
    throw new Error('Proxy shutdown still pending');
  }

  if (options.command === 'run') {
    const releaseRun = acquireLock(options, 'run.lock');
    try {
      if (await health(readState(options))) throw new Error('An owned proxy already runs');
      const { startStandaloneService } = require(path.join(ROOT, 'dist', 'standaloneService.js'));
      const p = files(options);
      fs.mkdirSync(p.directory, { recursive: true, mode: 0o700 });
      const state = {
        version: 1,
        pid: process.pid,
        port: options.port,
        token: randomBytes(32).toString('hex'),
        instance: randomUUID(),
      };
      const cleanup = () => {
        try {
          if (readState(options)?.instance === state.instance) fs.unlinkSync(p.state);
        } catch {
          // ignore
        }
        releaseRun();
      };
      const running = await startStandaloneService({
        ...options,
        token: state.token,
        instance: state.instance,
        onStop: () => {
          cleanup();
          process.exit(0);
        },
      });
      const temporary = `${p.state}.${state.instance}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, p.state);
      for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => {
          void running.stop().finally(() => {
            cleanup();
            process.exit(0);
          });
        });
      }
      return { status: 'running', endpoint: `http://127.0.0.1:${state.port}`, port: state.port, pid: state.pid };
    } catch (error) {
      releaseRun();
      throw error;
    }
  }

  const release = acquireLock(options);
  try {
    const current = readState(options);
    if (await health(current)) {
      if (current.port !== options.port) {
        throw new Error(`Owned proxy already runs on port ${current.port}`);
      }
      return { status: 'running', endpoint: `http://127.0.0.1:${current.port}`, port: current.port, pid: current.pid };
    }
    if (await externalProxyHealthy(options.port)) {
      return {
        status: 'running',
        endpoint: `http://127.0.0.1:${options.port}`,
        port: options.port,
        externalDesktopProxy: true,
      };
    }
    const runtime = path.join(ROOT, 'dist', 'standaloneService.js');
    if (!fs.existsSync(runtime)) throw new Error('Compiled runtime missing. Run npm run build first.');
    const p = files(options);
    const output = fs.openSync(p.log, 'a', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [SELF, 'run', '--port', String(options.port), '--data-dir', options.dataDirectory], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', output, output],
        cwd: options.dataDirectory,
      });
    } finally {
      fs.closeSync(output);
    }
    let failure;
    child.on('error', (error) => {
      failure = error;
    });
    child.on('exit', (code) => {
      failure = new Error(`Proxy exited (${code}); inspect ${p.log}`);
    });
    child.unref();
    for (let i = 0; i < 100; i++) {
      if (failure) throw failure;
      const candidate = readState(options);
      if (candidate?.pid === child.pid && candidate.port === options.port && (await health(candidate))) {
        return {
          status: 'running',
          endpoint: `http://127.0.0.1:${candidate.port}`,
          port: candidate.port,
          pid: candidate.pid,
        };
      }
      await sleep(100);
    }
    throw new Error(`Proxy did not become ready; inspect ${p.log}`);
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(await serviceCommand(parseServiceOptions(process.argv.slice(2))), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
