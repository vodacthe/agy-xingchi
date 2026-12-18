import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');

describe('release packaging exposes both providers', () => {
  it('declares the agy-beeknoee shim as a bin entry and ships it in the bundle', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.bin['agy-beeknoee']).toBe('bin/agy-beeknoee.mjs');
    expect(fs.existsSync(path.join(root, 'bin', 'agy-beeknoee.mjs'))).toBe(true);
    expect(pkg.files).toEqual(
      expect.arrayContaining(['install.ps1', 'install.sh', 'install-beeknoee.ps1', 'install-beeknoee.sh']),
    );
  });

  it('publishes the Beeknoee installers as release assets', () => {
    const workflow = read('.github/workflows/release.yml');
    expect(workflow).toContain('install-beeknoee.ps1');
    expect(workflow).toContain('install-beeknoee.sh');
  });

  it('keeps provider selection in the shared installers', () => {
    expect(read('install.ps1')).toContain("[string]$Provider");
    expect(read('install.sh')).toContain('--provider');
    expect(read('install-beeknoee.sh')).toContain('--provider beeknoee');
    expect(read('install-beeknoee.ps1')).toContain("-Provider 'beeknoee'");
  });
});
