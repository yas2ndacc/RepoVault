# RepoVault on-disk format (v1)

> **Status: placeholder (Phase 0).** The byte-level contract is written in Phase 1, together with
> `packages/core` and the committed test vectors in `packages/core/test/vectors/`. Until then,
> SPEC.md §5 (crypto, `vault.json`, `RVC1` chunks, thumbnail packs) and §7 (manifest) are the
> source of truth. After Phase 2 this format changes only with explicit approval.

Constants fixed so far (`packages/core/src/index.ts`, mirrored in `tools/decrypt-py`):

| Name                 | Value          |
| -------------------- | -------------- |
| `vault.json#format`  | `"repovault"`  |
| `vault.json#version` | `1`            |
| Chunk magic          | `RVC1` (ASCII) |
