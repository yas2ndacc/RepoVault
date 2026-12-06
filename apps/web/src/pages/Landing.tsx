import { KeyRound, Lock, LogIn, ShieldCheck, UserRound } from 'lucide-react';
import { ProtectionList } from '../components/ProtectionList';
import { Alert, Centered, buttonClass } from '../components/ui';

const AUTH_ERRORS: Record<string, string> = {
  denied: 'GitHub sign-in was cancelled.',
  state: 'The sign-in link expired or was opened in another browser. Please try again.',
  exchange: 'GitHub did not accept the sign-in. Please try again.',
  user: 'Signed in, but GitHub did not return your profile. Please try again.',
};

export function Landing() {
  const err = new URLSearchParams(location.search).get('auth_error');
  return (
    <Centered>
      <div className="w-full max-w-xl text-center">
        <div className="mx-auto mb-4 grid size-12 place-items-center rounded-xl bg-zinc-900 text-white dark:bg-white dark:text-zinc-900">
          <Lock aria-hidden className="size-6" />
        </div>
        <h1 className="text-4xl font-semibold tracking-tight text-zinc-900 dark:text-white">
          RepoVault
        </h1>
        <p className="mt-3 text-lg text-zinc-600 dark:text-zinc-400">
          End-to-end encrypted storage for your photos, videos and files, kept in private GitHub
          repositories you own.
        </p>
        {err && (
          <div className="mt-6 text-left">
            <Alert tone="error">{AUTH_ERRORS[err] ?? 'Sign-in failed. Please try again.'}</Alert>
          </div>
        )}
        <a href="/api/auth/login" className={`${buttonClass('primary')} mt-8 px-6 py-3 text-base`}>
          <LogIn aria-hidden className="size-5" /> Continue with GitHub
        </a>
        <div className="mt-10 grid gap-4 text-left sm:grid-cols-2">
          <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <UserRound aria-hidden className="mb-2 size-5 text-zinc-500" />
            <h2 className="font-medium text-zinc-900 dark:text-white">GitHub login</h2>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
              Who you are. Lets RepoVault create and write its own private repos on your account.
            </p>
          </div>
          <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <KeyRound aria-hidden className="mb-2 size-5 text-zinc-500" />
            <h2 className="font-medium text-zinc-900 dark:text-white">Vault passphrase</h2>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
              What decrypts your files. It never leaves your device, and GitHub never sees it.
            </p>
          </div>
        </div>
        <details className="mt-8 rounded-xl border border-zinc-200 p-4 text-left dark:border-zinc-800">
          <summary className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-zinc-900 dark:text-white">
            <ShieldCheck aria-hidden className="size-4 text-emerald-600" /> How your data is
            protected
          </summary>
          <div className="mt-3">
            <ProtectionList />
          </div>
        </details>
        <p className="mt-6 text-xs text-zinc-500">
          Works best in a current Chrome, Edge, Firefox or Safari; install it as an app from your
          browser&apos;s menu.
        </p>
      </div>
    </Centered>
  );
}
