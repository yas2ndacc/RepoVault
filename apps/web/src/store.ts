/**
 * App state machine (Zustand). Keys live only here, in memory: `lock()` drops them and the
 * non-extractable DEK becomes unreachable. Nothing in this store is persisted.
 */
import type { CreatedVault, Root, Secret, UnlockedVault, VaultJson } from '@repovault/core';
import { GitHubClient } from '@repovault/github';
import { create } from 'zustand';
import { Session, SignedOutError } from './lib/session';
import { type Settings, loadSettings, saveSettings } from './lib/settings';
import { type KdfRunner, workerKdf } from './vault/kdf';
import {
  AlreadySetUpError,
  NoAccessError,
  detectVault,
  openRoot,
  setupVault,
} from './vault/service';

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

export type AppState = {
  phase: Phase;
  user: User | null;
  settings: Settings;
  vault: VaultJson | null;
  unlocked: UnlockedVault | null;
  root: Root | null;
  error: string | null;
  noAccessRepo: string | null;
  lastActivity: number;
  init(): Promise<void>;
  completeSetup(created: CreatedVault): Promise<void>;
  unlock(secret: Secret): Promise<void>;
  lock(): void;
  logout(): Promise<void>;
  touch(): void;
  setSettings(s: Settings): void;
};

export type Deps = { session: Session; gh: GitHubClient; kdf: KdfRunner };

function defaultDeps(): Deps {
  const session = new Session();
  return { session, gh: new GitHubClient({ token: session.tokenProvider }), kdf: workerKdf };
}

export function createAppStore(deps: Deps = defaultDeps()) {
  return create<AppState>()((set, get) => {
    const loc = () => ({ owner: get().user?.login ?? '', prefix: get().settings.prefix });

    const fail = (e: unknown) => {
      if (e instanceof SignedOutError) {
        set({ phase: 'signed-out', user: null, unlocked: null, root: null, vault: null });
      } else if (e instanceof NoAccessError) {
        set({ phase: 'no-access', noAccessRepo: e.repo });
      } else {
        set({ phase: 'error', error: e instanceof Error ? e.message : 'Something went wrong' });
      }
    };

    return {
      phase: 'loading',
      user: null,
      settings: loadSettings(),
      vault: null,
      unlocked: null,
      root: null,
      error: null,
      noAccessRepo: null,
      lastActivity: Date.now(),

      async init() {
        set({ phase: 'loading', error: null });
        try {
          const info = await deps.session.ensure();
          set({ user: { login: info.login, avatarUrl: info.avatarUrl } });
          const d = await detectVault(deps.gh, loc());
          if (d.kind === 'unlock')
            set({ phase: get().unlocked ? 'unlocked' : 'locked', vault: d.vault });
          else set({ phase: d.kind });
        } catch (e) {
          fail(e);
        }
      },

      async completeSetup(created) {
        try {
          const root = await setupVault(deps.gh, loc(), created);
          set({
            phase: 'unlocked',
            vault: created.vault,
            unlocked: created.unlocked,
            root,
            lastActivity: Date.now(),
          });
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
          const root = await openRoot(deps.gh, loc(), unlocked);
          set({ phase: 'unlocked', unlocked, root, lastActivity: Date.now() });
        } catch (e) {
          fail(e);
        }
      },

      lock() {
        if (get().phase === 'unlocked') set({ phase: 'locked', unlocked: null, root: null });
      },

      async logout() {
        set({ unlocked: null, root: null, vault: null, user: null });
        await deps.session.logout();
        set({ phase: 'signed-out' });
      },

      touch() {
        set({ lastActivity: Date.now() });
      },

      setSettings(s) {
        saveSettings(s);
        set({ settings: s });
      },
    };
  });
}

export const useApp = createAppStore();
