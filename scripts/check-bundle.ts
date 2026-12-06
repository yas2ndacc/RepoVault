/**
 * Scans the built web app for anything secret-looking (SPEC §12 Phase 2, CLAUDE.md invariants).
 * Usage: tsx scripts/check-bundle.ts [distDir]. Exits non-zero on findings.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PATTERNS: [string, RegExp][] = [
  ['GitHub token', /\bgh[opsur]_[A-Za-z0-9]{20,}/],
  ['GitHub fine-grained PAT', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['client secret env name', /GITHUB_CLIENT_SECRET|SESSION_COOKIE_KEY/],
  // Octokit ships `client_secret=[REDACTED]` redaction code; flag only an actual secret value.
  ['client secret value', /client_secret["']?\s*[:=]\s*["']?[0-9a-f]{40}\b/],
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Real secret values from the local .dev.vars, if present, must not appear either. */
function localSecrets(): string[] {
  const p = fileURLToPath(new URL('../apps/worker/.dev.vars', import.meta.url));
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8')
    .split('\n')
    .map((l) => /^(GITHUB_CLIENT_SECRET|SESSION_COOKIE_KEY)\s*=\s*"?([^"\s]+)"?/.exec(l)?.[2])
    .filter((v): v is string => !!v && v.length >= 16 && !v.includes('replace_me'));
}

export function scanBundle(dist: string): string[] {
  const findings: string[] = [];
  const secrets = localSecrets();
  for (const file of walk(dist)) {
    if (!/\.(js|mjs|html|css|json|map|txt|webmanifest)$/.test(file) && !file.endsWith('_headers'))
      continue;
    const text = readFileSync(file, 'utf8');
    for (const [name, re] of PATTERNS) if (re.test(text)) findings.push(`${name} in ${file}`);
    for (const s of secrets)
      if (text.includes(s)) findings.push(`a value from .dev.vars in ${file}`);
  }
  return findings;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dist = process.argv[2] ?? fileURLToPath(new URL('../apps/web/dist', import.meta.url));
  const findings = scanBundle(dist);
  if (findings.length) {
    console.error(`Bundle check FAILED:\n  ${findings.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`Bundle check passed (${dist}).`);
}
