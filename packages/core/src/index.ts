/**
 * @repovault/core — pure TypeScript vault core (no DOM).
 *
 * Phase 0 placeholder: only format identifiers. Crypto, the RVC1 codec, chunking and the
 * manifest merge land in Phase 1 (see SPEC.md §5, §7 and docs/FORMAT.md).
 */

/** Value of `vault.json#format`. */
export const FORMAT_NAME = 'repovault';

/** Value of `vault.json#version`. */
export const FORMAT_VERSION = 1;

/** ASCII magic at the start of every RVC1 chunk object. */
export const RVC1_MAGIC = 'RVC1';
