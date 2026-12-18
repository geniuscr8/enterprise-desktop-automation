import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCAN_DIRS = ['src', 'config'];
const SCAN_EXT = /\.(ts|tsx|json|html)$/;

/** password/secret/token followed by a quoted 6+ char literal. */
const SECRET_LITERAL = /(password|secret|token)\s*[:=]\s*["'][^"']{6,}["']/i;

/** Lines that legitimately mention the words but hold no credential value. */
function isAllowlisted(line: string): boolean {
  return line.includes('Env') || line.includes('process.env') || line.includes('***');
}

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const p = join(dir, entry.name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (SCAN_EXT.test(entry.name)) out.push(p);
  }
}

describe('security: no plaintext secrets in source', () => {
  it('no source file embeds a password/secret/token literal', () => {
    const files: string[] = [];
    for (const dir of SCAN_DIRS) walk(join(ROOT, dir), files);

    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (SECRET_LITERAL.test(line) && !isAllowlisted(line)) {
          violations.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it('electron main process is hardened (contextIsolation, no nodeIntegration, sandbox)', () => {
    const mainPath = join(ROOT, 'src/desktop/main.ts');
    if (!existsSync(mainPath)) {
      throw new Error('src/desktop/main.ts not found — desktop layer not implemented yet');
    }
    const main = readFileSync(mainPath, 'utf8');
    expect(main).toContain('contextIsolation: true');
    expect(main).toContain('nodeIntegration: false');
    expect(main).toContain('sandbox: true');
  });

  it('preload bridge uses contextBridge only (no node integration, no require)', () => {
    const preloadPath = join(ROOT, 'src/desktop/preload.ts');
    expect(existsSync(preloadPath)).toBe(true);
    const preload = readFileSync(preloadPath, 'utf8');

    expect(preload).toContain('contextBridge');
    expect(preload).not.toContain('nodeIntegration: true');
    expect(preload).not.toContain('require(');
  });
});
