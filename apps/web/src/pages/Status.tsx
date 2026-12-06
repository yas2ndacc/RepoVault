import { ExternalLink, Loader2 } from 'lucide-react';
import { Alert, Button, Card, Centered, buttonClass } from '../components/ui';
import { useApp } from '../store';

export function Loading() {
  return (
    <Centered>
      <p className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400" role="status">
        <Loader2 aria-hidden className="size-4 animate-spin" /> Loading…
      </p>
    </Centered>
  );
}

export function NeedsInstall() {
  const { init, logout } = useApp();
  return (
    <Centered>
      <Card>
        <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">
          Install RepoVault on GitHub
        </h1>
        <p className="mt-3 text-sm text-zinc-700 dark:text-zinc-300">
          RepoVault needs to be installed on your GitHub account so it can create and write its own
          private repos.
        </p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-zinc-700 dark:text-zinc-300">
          <li>
            Choose <strong>Only select repositories</strong>. RepoVault automatically gets access to
            the repos it creates, and to nothing else.
          </li>
          <li>
            If GitHub asks you to pick at least one repository, pick any small one; RepoVault won't
            touch it.
          </li>
        </ul>
        <div className="mt-6 flex justify-between">
          <Button variant="ghost" onClick={() => void logout()}>
            Sign out
          </Button>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => void init()}>
              I've installed it
            </Button>
            <a className={buttonClass('primary')} href="/api/auth/install">
              Install on GitHub <ExternalLink aria-hidden className="size-4" />
            </a>
          </div>
        </div>
      </Card>
    </Centered>
  );
}

export function NoAccess() {
  const { noAccessRepo, init } = useApp();
  return (
    <Centered>
      <Card>
        <h1 className="text-2xl font-semibold text-zinc-900 dark:text-white">
          Grant RepoVault access
        </h1>
        <p className="mt-3 text-sm text-zinc-700 dark:text-zinc-300">
          A repository named <code>{noAccessRepo}</code> already exists on your account, but
          RepoVault can't see it. This usually means the app was reinstalled with "Only select
          repositories".
        </p>
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-sm text-zinc-700 dark:text-zinc-300">
          <li>Open your GitHub App installations.</li>
          <li>
            Next to RepoVault click <strong>Configure</strong>, add <code>{noAccessRepo}</code> (and
            any other RepoVault repos), and save.
          </li>
          <li>Come back and click "Check again".</li>
        </ol>
        <div className="mt-6 flex justify-end gap-2">
          <a
            className={buttonClass('secondary')}
            href="https://github.com/settings/installations"
            target="_blank"
            rel="noreferrer noopener"
          >
            Open GitHub settings <ExternalLink aria-hidden className="size-4" />
          </a>
          <Button onClick={() => void init()}>Check again</Button>
        </div>
      </Card>
    </Centered>
  );
}

export function ErrorView() {
  const { error, init } = useApp();
  return (
    <Centered>
      <Card>
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
          Something went wrong
        </h1>
        <div className="mt-3">
          <Alert tone="error">{error ?? 'Unknown error'}</Alert>
        </div>
        <div className="mt-6 flex justify-end">
          <Button onClick={() => void init()}>Try again</Button>
        </div>
      </Card>
    </Centered>
  );
}
