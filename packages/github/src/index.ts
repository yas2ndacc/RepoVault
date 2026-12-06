/**
 * @repovault/github — typed GitHub client wrapper.
 *
 * Phase 0 placeholder: constants verified in docs/DECISIONS.md. The Octokit client, git-data
 * commit helper, shard manager and rate budget land in Phases 2–4.
 */

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';

/** Media type for raw blob bytes. CORS-verified in Phase 0 (ADR-004). */
export const GITHUB_RAW_MEDIA_TYPE = 'application/vnd.github.raw+json';

/**
 * Internal budget for content-creating requests. GitHub documents 80/min and 500/hour
 * (ADR-005); we keep headroom.
 */
export const CONTENT_CREATION_BUDGET = { perMinute: 70, perHour: 450 } as const;
