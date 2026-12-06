/** HTTP Range handling for the streaming Service Worker (pure, unit-tested). */

/** One 206 response covers at most this many chunks: bounded memory; browsers ask for the rest. */
export const MAX_SPAN_CHUNKS = 2;

/**
 * The byte window to serve: `null` = no Range header (whole file, 200), `'bad'` = 416.
 * Ranged responses are trimmed to MAX_SPAN_CHUNKS chunks (a shorter 206 is valid HTTP).
 */
export function planRange(
  header: string | null,
  size: number,
  chunkSize: number,
): { start: number; end: number; partial: boolean } | 'bad' {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return 'bad';
  let start: number;
  let end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'bad';
  const limit = (Math.floor(start / chunkSize) + MAX_SPAN_CHUNKS) * chunkSize - 1;
  return { start, end: Math.min(end, limit), partial: true };
}

/** Which slice of chunk `index` covers [pos, end]. */
export function sliceOf(
  pos: number,
  end: number,
  index: number,
  chunkSize: number,
  chunkLength: number,
) {
  const from = pos - index * chunkSize;
  const to = Math.min(chunkLength, end - index * chunkSize + 1);
  return { from, to };
}
