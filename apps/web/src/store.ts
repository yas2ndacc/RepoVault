/**
 * App state machine (Zustand). Keys and decrypted data live only here, in memory: `lock()` drops
 * them, revokes every decrypted blob: URL and stops the workers. Nothing here is persisted.
 */
import type { CreatedVault, Secret, UnlockedVault, VaultJson } from '@repovault/core';
import { GitHubClient } from '@repovault/github';
import { create } from 'zustand';
import { Session, SignedOutError } from './lib/session';
import { type Settings, loadSettings, saveSettings } from './lib/settings';
import { type BlobCache, IdbStore, type JobStore } from './vault/cache';
import { type KdfRunner, type Rekey, workerKdf } from './vault/kdf';
import { type LibraryCtx, purgeExpired } from './vault/library';
import { ManifestStore } from './vault/manifest-store';
import { VaultReader } from './vault/reader';
import { StreamServer } from './vault/streams';
import {
  AlreadySetUpError,
  NoAccessError,
  createDataShard,
  detectVault,
  saveVaultJson,
  setupVault,
} from './vault/service';
import { type ChunkEncryptor, type MediaProcessor, Uploader } from './vault/uploader';

export type Phase =
  | 'loading'
  | 'signed-out'
  | 'needs-install'
  | 'no-access'
  | 'setup'
  | 'locked'
  | 'unlocked'
  | 'error';

type User = { login: string; avatarUrl: string };

/** Everything that exists only while unlocked. */
export type Library = {
  unlocked: UnlockedVault;
  manifest: ManifestStore;
  reader: VaultReader;
  streams: StreamServer;
  uploader: Uploader;
  /** For library actions (favorite, trash, albums…). */
  ctx: LibraryCtx;
  dispose(): void;
};

export type AppState = {
  phase: Phase;
  user: User | null;
  settings: Settings;
  vault: VaultJson | null;
  lib: Library | null;
  error: string | null;
  noAccessRepo: string | null;
  lastActivity: number;
  /** Our content budget paused writes until this time (ms epoch), for the upload panel. */
  budgetPausedUntil: number;
  init(): Promise<void>;
  completeSetup(created: CreatedVault): Promise<void>;
  unlock(secret: Secret): Promise<void>;
  lock(): void;
  logout(): Promise<void>;
  touch(): void;
  setSettings(s: Settings): void;
  /** Change the passphrase or replace the recovery key. Returns a new recovery key to show once. */
  rekey(current: Secret, change: Rekey): Promise<string | undefined>;
};

type Storage = BlobCache & JobStore;

export type Deps = {
  session: Session;
  gh: GitHubClient;
  kdf: KdfRunner;
  /** Encrypted local cache + upload job records, per GitHub login and vault prefix. */
  storage: (name: string) => Storage;
  /** Media/crypto workers (created on first use). */
  workers: () =>
    | (MediaProcessor & ChunkEncryptor & { terminate?(): void })
    | Promise<MediaProcessor & ChunkEncryptor & { terminate?(): void }>;
  events: { budgetWait: (ms: number) => void };
};

function defaultDeps(): Deps {
  const session = new Session();
  const events = { budgetWait: (_ms: number) => {} };
  return {
    session,
    gh: new GitHubClient({
      token: session.tokenProvider,
      onBudgetWait: (ms) => events.budgetWait(ms),
    }),
    kdf: workerKdf,
    storage: (name) => new IdbStore(name),
    workers: async () => new (await import('./vault/pool')).WorkerPool(),
    events,
  };
}

async function openLibrary(
  deps: Deps,
  owner: string,
  prefix: string,
  unlocked: UnlockedVault,
): Promise<Library> {
  const storage = deps.storage(`${owner}-${prefix}`);
  const manifest = await ManifestStore.load(deps.gh, { owner, prefix }, unlocked, storage);
  const reader = new VaultReader(deps.gh, owner, unlocked, storage);
  const streams = new StreamServer(reader);
  let pool: Awaited<ReturnType<Deps['workers']>> | null = null;
  const workers = async () => (pool ??= await deps.workers());
  const uploader = new Uploader({
    gh: deps.gh,
    owner,
    unlocked,
    manifest,
    jobs: storage,
    media: {
      sha256: async (f) => (await workers()).sha256(f),
      analyze: async (f, c) => (await workers()).analyze(f, c),
      toAvif: async (f, c) => (await workers()).toAvif?.(f, c) ?? null,
    },
    encryptor: { encrypt: async (f, i, o) => (await workers()).encrypt(f, i, o) },
    createShard: (n) => createDataShard(deps.gh, { owner, prefix }, n),
  });
  // SPEC §8: trash older than 30 days is purged; best effort, in the background.
  const ctx: LibraryCtx = { manifest, gh: deps.gh, owner };
  void purgeExpired(ctx).catch(() => undefined);
  return {
    unlocked,
    ctx,
    manifest,
    reader,
    streams,
    uploader,
    dispose() {
      uploader.cancelAll();
      streams.dispose();
      reader.dispose();
      pool?.terminate?.();
    },
  };
}

export function createAppStore(deps: Deps = defaultDeps()) {
  return create<AppState>()((set, get) => {
    const loc = () => ({ owner: get().user?.login ?? '', prefix: get().settings.prefix });

    deps.events.budgetWait = (ms) => set({ budgetPausedUntil: Date.now() + ms });

    const fail = (e: unknown) => {
      get().lib?.dispose();
      if (e instanceof SignedOutError) {
        set({ phase: 'signed-out', user: null, lib: null, vault: null });
      } else if (e instanceof NoAccessError) {
        set({ phase: 'no-access', noAccessRepo: e.repo, lib: null });
      } else {
        set({
          phase: 'error',
          error: e instanceof Error ? e.message : 'Something went wrong',
          lib: null,
        });
      }
    };

    return {
      phase: 'loading',
      user: null,
      settings: loadSettings(),
      vault: null,
      lib: null,
      error: null,
      noAccessRepo: null,
      lastActivity: Date.now(),
      budgetPausedUntil: 0,

      async init() {
        set({ phase: 'loading', error: null });
        try {
          const info = await deps.session.ensure();
          set({ user: { login: info.login, avatarUrl: info.avatarUrl } });
          const d = await detectVault(deps.gh, loc());
          if (d.kind === 'unlock')
            set({ phase: get().lib ? 'unlocked' : 'locked', vault: d.vault });
          else set({ phase: d.kind });
        } catch (e) {
          fail(e);
        }
      },

      async completeSetup(created) {
        try {
          await setupVault(deps.gh, loc(), created);
          const lib = await openLibrary(deps, loc().owner, loc().prefix, created.unlocked);
          set({ phase: 'unlocked', vault: created.vault, lib, lastActivity: Date.now() });
        } catch (e) {
          if (e instanceof AlreadySetUpError) set({ phase: 'locked', vault: e.vault });
          else fail(e);
          throw e;
        }
      },

      /** Throws WrongKeyError for the UI to show; other failures move to an error phase. */
      async unlock(secret) {
        const vault = get().vault;
        if (!vault) throw new Error('no vault loaded');
        const unlocked = await deps.kdf.unlock(vault, secret);
        try {
          const lib = await openLibrary(deps, loc().owner, loc().prefix, unlocked);
          set({ phase: 'unlocked', lib, lastActivity: Date.now() });
        } catch (e) {
          fail(e);
        }
      },

      lock() {
        const lib = get().lib;
        if (get().phase !== 'unlocked' || !lib) return;
        lib.dispose();
        set({ phase: 'locked', lib: null });
      },

      async logout() {
        get().lib?.dispose();
        set({ lib: null, vault: null, user: null });
        await deps.session.logout();
        set({ phase: 'signed-out' });
      },

      touch() {
        set({ lastActivity: Date.now() });
      },

      async rekey(current, change) {
        const vault = get().vault;
        if (!vault) throw new Error('no vault loaded');
        const r = await deps.kdf.rekey(vault, current, change);
        await saveVaultJson(deps.gh, loc(), r.vault);
        set({ vault: r.vault });
        return r.recoveryKey;
      },

      setSettings(s) {
        saveSettings(s);
        set({ settings: s });
      },
    };
  });
}

export const useApp = createAppStore();
