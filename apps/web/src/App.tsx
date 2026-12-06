import { FORMAT_NAME, FORMAT_VERSION } from '@repovault/core';

export function App() {
  return (
    <main className="min-h-dvh grid place-items-center bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <div className="max-w-md p-6 text-center">
        <h1 className="text-3xl font-semibold tracking-tight">RepoVault</h1>
        <p className="mt-3 text-zinc-600 dark:text-zinc-400">
          End-to-end encrypted storage for your photos, videos and files, kept in your own private
          GitHub repositories.
        </p>
        <p className="mt-6 text-xs text-zinc-500">
          Scaffold · format {FORMAT_NAME} v{FORMAT_VERSION}
        </p>
      </div>
    </main>
  );
}
