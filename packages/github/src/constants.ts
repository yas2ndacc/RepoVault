export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';

/** Media type for raw blob/file bytes. CORS-verified in Phase 0 (ADR-004). */
export const GITHUB_RAW_MEDIA_TYPE = 'application/vnd.github.raw+json';

/**
 * Internal budget for content-creating requests. GitHub documents 80/min and 500/hour
 * (ADR-005); we keep headroom. Enforced by the upload queue (Phase 3).
 */
export const CONTENT_CREATION_BUDGET = { perMinute: 70, perHour: 450 } as const;
