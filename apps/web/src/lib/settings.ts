/**
 * Non-secret device preferences. This is the ONLY module allowed to touch localStorage
 * (enforced by test/no-token-storage.test.ts). Never store tokens, keys or vault data here.
 */
export type Settings = { prefix: string; autoLockMinutes: number };

const STORAGE_NAME = 'rv.settings.v1';
export const DEFAULT_SETTINGS: Settings = { prefix: 'repovault', autoLockMinutes: 15 };

export function isValidPrefix(p: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,29}$/.test(p);
}

export function loadSettings(): Settings {
  try {
    const raw = JSON.parse(
      globalThis.localStorage?.getItem(STORAGE_NAME) ?? '{}',
    ) as Partial<Settings>;
    return {
      prefix:
        typeof raw.prefix === 'string' && isValidPrefix(raw.prefix)
          ? raw.prefix
          : DEFAULT_SETTINGS.prefix,
      autoLockMinutes:
        typeof raw.autoLockMinutes === 'number' &&
        raw.autoLockMinutes >= 1 &&
        raw.autoLockMinutes <= 240
          ? raw.autoLockMinutes
          : DEFAULT_SETTINGS.autoLockMinutes,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(s: Settings): void {
  globalThis.localStorage?.setItem(STORAGE_NAME, JSON.stringify(s));
}
