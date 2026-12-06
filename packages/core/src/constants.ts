/** Value of `vault.json#format`. */
export const FORMAT_NAME = 'repovault';

/** Value of `vault.json#version`. */
export const FORMAT_VERSION = 1;

/** ASCII magic at the start of every RVC1 object. */
export const RVC1_MAGIC = 'RVC1';

const MiB = 1024 * 1024;

/** Plaintext chunk size: default 8 MiB, configurable 4–16 MiB (SPEC §5.3). */
export const CHUNK_SIZE = { default: 8 * MiB, min: 4 * MiB, max: 16 * MiB } as const;

/** Compressed output is kept only if it saves at least this fraction (SPEC §6.2). */
export const MIN_COMPRESSION_SAVING = 0.05;
