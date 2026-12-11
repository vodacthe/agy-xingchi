import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-xingchi-state-'));
process.env.AGY_XINGCHI_STATE_DIR = home;

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
