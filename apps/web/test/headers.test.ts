import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const headers = readFileSync(fileURLToPath(new URL('../public/_headers', import.meta.url)), 'utf8');

function csp(): Map<string, string> {
  const line = headers.split('\n').find((l) => l.trim().startsWith('Content-Security-Policy:'));
  if (!line) throw new Error('CSP header missing');
  const value = line.slice(line.indexOf(':') + 1);
  return new Map(
    value
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...rest] = d.split(/\s+/);
        return [name ?? '', rest.join(' ')] as const;
      }),
  );
}

describe('static security headers (SPEC §10)', () => {
  it('pins the CSP directives from the spec', () => {
    const p = csp();
    expect(p.get('default-src')).toBe("'self'");
    expect(p.get('script-src')).toBe("'self' 'wasm-unsafe-eval'");
    expect(p.get('connect-src')).toBe("'self' https://api.github.com");
    expect(p.get('frame-ancestors')).toBe("'none'");
    expect(p.get('base-uri')).toBe("'none'");
    // No third-party script origins and no 'unsafe-eval'.
    expect(p.get('script-src')).not.toMatch(/https?:|'unsafe-eval'/);
  });

  it('sets the other hardening headers', () => {
    expect(headers).toMatch(/Referrer-Policy: no-referrer/);
    expect(headers).toMatch(/X-Content-Type-Options: nosniff/);
    expect(headers).toMatch(/Permissions-Policy: /);
  });
});
