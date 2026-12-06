import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(tsx?)$/.test(f) ? [p] : [];
  });
}

describe('client-side storage rules (CLAUDE.md security invariants)', () => {
  const sources = files(SRC).map((p) => ({
    path: relative(SRC, p),
    text: readFileSync(p, 'utf8'),
  }));

  it('only lib/settings.ts touches localStorage/sessionStorage; nothing touches document.cookie', () => {
    const offenders = sources
      .filter(
        (s) => /\b(localStorage|sessionStorage)\b/.test(s.text) && s.path !== 'lib/settings.ts',
      )
      .map((s) => s.path);
    expect(offenders).toEqual([]);
    expect(sources.filter((s) => /document\.cookie/.test(s.text)).map((s) => s.path)).toEqual([]);
  });

  it('settings never persists anything token- or key-like', () => {
    const code = sources.find((s) => s.path === 'lib/settings.ts')!.text;
    const settings = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''); // ignore comments
    expect(settings).not.toMatch(/token|secret|passphrase|recovery|dek|key\b/i);
  });

  it('tokens never go into URLs', () => {
    const offenders = sources.filter((s) => /[?&](access_)?token=/.test(s.text)).map((s) => s.path);
    expect(offenders).toEqual([]);
  });
});
