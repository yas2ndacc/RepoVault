/**
 * Authenticated encryption for cookie payloads: base64url(nonce(12) || AES-256-GCM(json)).
 * The AAD is the cookie's purpose, so an OAuth-state cookie can't be replayed as a session.
 */
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secretB64: string): Promise<CryptoKey> {
  let p = keyCache.get(secretB64);
  if (!p) {
    const raw = Uint8Array.from(atob(secretB64), (ch) => ch.charCodeAt(0));
    if (raw.length !== 32) throw new Error('SESSION_COOKIE_KEY must be 32 bytes of base64');
    p = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    keyCache.set(secretB64, p);
  }
  return p;
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export async function seal(secret: string, purpose: string, value: unknown): Promise<string> {
  const key = await importKey(secret);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(purpose) },
    key,
    new TextEncoder().encode(JSON.stringify(value)),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(nonce);
  out.set(new Uint8Array(ct), 12);
  return b64url(out);
}

/** Returns null for anything that doesn't authenticate. Never throws on attacker input. */
export async function unseal<T>(
  secret: string,
  purpose: string,
  sealed: string | undefined,
): Promise<T | null> {
  if (!sealed) return null;
  const bytes = fromB64url(sealed);
  if (!bytes || bytes.length < 12 + 16) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes.subarray(0, 12),
        additionalData: new TextEncoder().encode(purpose),
      },
      await importKey(secret),
      bytes.subarray(12),
    );
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch {
    return null;
  }
}
