/// <reference lib="webworker" />
/**
 * Service Worker (SPEC §9): precaches the app shell (offline start / PWA install) and serves
 * `/stream/<token>/<name>` with HTTP Range support, so videos seek and big files download as a
 * stream with flat memory.
 *
 * Security: the SW holds no keys, tokens or plaintext at rest. For every chunk it asks the open,
 * unlocked page over a MessageChannel; the page fetches, verifies and decrypts the chunk and hands
 * back the bytes. Locked page (or no page) → 401.
 */
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { planRange, sliceOf } from './vault/range';

declare const self: ServiceWorkerGlobalScope;

precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/^\/api\//, /^\/stream\//],
  }),
);

self.addEventListener('install', () => void self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

type Meta = { size: number; mime: string; name: string; chunkSize: number; count: number };
type Reply = { ok: true; meta?: Meta; bytes?: ArrayBuffer } | { ok: false; error: string };

function ask(client: Client, msg: object): Promise<Reply> {
  const ch = new MessageChannel();
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, error: 'timeout' }), 60_000);
    ch.port1.onmessage = (m: MessageEvent<Reply>) => {
      clearTimeout(t);
      resolve(m.data);
    };
    client.postMessage({ type: 'rv-stream', ...msg }, [ch.port2]);
  });
}

/** Find the window that issued this stream token (the requester first, then any other). */
async function owner(
  event: FetchEvent,
  token: string,
): Promise<{ client: Client; meta: Meta } | null> {
  const first = event.clientId ? await self.clients.get(event.clientId) : undefined;
  const all = await self.clients.matchAll({ type: 'window' });
  for (const c of [first, ...all.filter((x) => x.id !== first?.id)]) {
    if (!c) continue;
    const r = await ask(c, { op: 'meta', token });
    if (r.ok && r.meta) return { client: c, meta: r.meta };
  }
  return null;
}

async function serve(event: FetchEvent): Promise<Response> {
  const url = new URL(event.request.url);
  const token = url.pathname.split('/')[2] ?? '';
  const found = await owner(event, token);
  if (!found) return new Response('Vault is locked', { status: 401 });
  const { client, meta } = found;

  const plan = planRange(event.request.headers.get('range'), meta.size, meta.chunkSize);
  if (plan === 'bad')
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${meta.size}` },
    });
  const { start, end, partial } = plan;

  let pos = start;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (pos > end || meta.size === 0) return ctrl.close();
      const index = Math.floor(pos / meta.chunkSize);
      const r = await ask(client, { op: 'chunk', token, index });
      if (!r.ok || !r.bytes) return ctrl.error(new Error(r.ok ? 'no data' : r.error));
      const chunk = new Uint8Array(r.bytes);
      const { from, to } = sliceOf(pos, end, index, meta.chunkSize, chunk.length);
      ctrl.enqueue(chunk.subarray(from, to));
      pos += to - from;
    },
  });

  const headers = new Headers({
    'Content-Type': meta.mime || 'application/octet-stream',
    'Content-Length': String(meta.size === 0 ? 0 : end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (url.searchParams.has('dl'))
    headers.set(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
    );
  if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${meta.size}`);
  return new Response(body, { status: partial ? 206 : 200, headers });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/stream/'))
    event.respondWith(serve(event));
});
