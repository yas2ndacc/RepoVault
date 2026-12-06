/**
 * The unlocked app (SPEC §9): gallery with views (all, favorites, albums, trash), search and type
 * filters, multi-select actions, drag-and-drop upload, lightbox and the upload panel.
 */
import type { FileEntry, FileKind } from '@repovault/core';
import {
  FolderPlus,
  Heart,
  Images,
  Lock,
  LogOut,
  Pencil,
  RotateCcw,
  Search,
  Settings as SettingsIcon,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Gallery, dateOf } from '../components/Gallery';
import { Lightbox } from '../components/Lightbox';
import { Settings } from './Settings';
import { UploadPanel } from '../components/UploadPanel';
import { Button, inputClass } from '../components/ui';
import { useManifestVersion } from '../hooks';
import { formatBytes } from '../lib/format';
import { type Library as Lib, useApp } from '../store';
import * as lib from '../vault/library';

type View =
  | { kind: 'all' }
  | { kind: 'favorites' }
  | { kind: 'trash' }
  | { kind: 'settings' }
  | { kind: 'album'; id: string };
type KindFilter = 'all' | FileKind;

const sameView = (a: View, b: View) =>
  a.kind === b.kind && (a.kind !== 'album' || (b.kind === 'album' && a.id === b.id));

export function Library() {
  const l = useApp((s) => s.lib);
  return l ? <LibraryView lib={l} /> : null;
}

function LibraryView({ lib: L }: { lib: Lib }) {
  const { user, lock, logout } = useApp();
  const version = useManifestVersion(L.manifest);
  const ctx = L.ctx;
  const [view, setView] = useState<View>({ kind: 'all' });
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Pick up other devices' changes when the tab regains focus.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') void L.manifest.refresh().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [L]);

  // Warn before closing the tab mid-upload.
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (L.uploader.isBusy()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBefore);
    return () => window.removeEventListener('beforeunload', onBefore);
  }, [L]);

  const all = useMemo(() => L.manifest.all(), [L, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const albums = useMemo(() => lib.liveAlbums(L.manifest), [L, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const stats = useMemo(() => lib.stats(L.manifest), [L, version]); // eslint-disable-line react-hooks/exhaustive-deps

  const entries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all
      .filter((e) => (view.kind === 'trash' ? !!e.deletedAt : !e.deletedAt))
      .filter((e) => view.kind !== 'favorites' || e.favorite)
      .filter((e) => view.kind !== 'album' || e.albumIds.includes(view.id))
      .filter((e) => kind === 'all' || e.kind === kind)
      .filter((e) => !q || e.name.toLowerCase().includes(q))
      .sort((a, b) =>
        dateOf(a) < dateOf(b) ? 1 : dateOf(a) > dateOf(b) ? -1 : a.id < b.id ? 1 : -1,
      );
  }, [all, view, kind, query]);

  const run = useCallback((p: Promise<unknown>, ok?: string) => {
    p.then(
      () => ok && setToast(ok),
      (e: unknown) =>
        setToast(
          `Couldn't save: ${e instanceof Error ? e.message : 'unknown error'}. Your change is kept and will retry.`,
        ),
    );
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const changeView = (v: View) => {
    setView(v);
    setSelected(new Set());
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const toggle = (e: FileEntry, range: boolean) => {
    const next = new Set(selected);
    if (range && anchor) {
      const a = entries.findIndex((x) => x.id === anchor);
      const b = entries.findIndex((x) => x.id === e.id);
      if (a >= 0 && b >= 0)
        for (const x of entries.slice(Math.min(a, b), Math.max(a, b) + 1)) next.add(x.id);
    } else if (next.has(e.id)) next.delete(e.id);
    else next.add(e.id);
    setAnchor(e.id);
    setSelected(next);
  };

  const ids = [...selected];
  const clear = () => setSelected(new Set());

  const addFiles = (files: FileList | File[] | null) => {
    if (!files?.length) return;
    void L.uploader.add([...files]);
  };

  const openIdx = openId ? entries.findIndex((e) => e.id === openId) : -1;
  const open = openIdx >= 0 ? entries[openIdx] : undefined;
  const prevId = entries[openIdx - 1]?.id;
  const nextId = openIdx >= 0 ? entries[openIdx + 1]?.id : undefined;
  const currentAlbum = view.kind === 'album' ? albums.find((a) => a.id === view.id) : undefined;
  const title =
    view.kind === 'all'
      ? 'All files'
      : view.kind === 'favorites'
        ? 'Favorites'
        : view.kind === 'trash'
          ? 'Trash'
          : view.kind === 'settings'
            ? 'Settings'
            : (currentAlbum?.name ?? 'Album');

  return (
    <div
      className="flex h-dvh flex-col bg-zinc-50 dark:bg-zinc-950"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        addFiles(e.dataTransfer.files);
      }}
    >
      <header className="flex items-center gap-2 border-b border-zinc-200 bg-white px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-900">
        <span className="mr-2 font-semibold text-zinc-900 dark:text-white">RepoVault</span>
        <label className="relative hidden max-w-sm flex-1 sm:block">
          <Search aria-hidden className="absolute top-2.5 left-3 size-4 text-zinc-400" />
          <input
            type="search"
            placeholder="Search file names"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className={`${inputClass} pl-9`}
          />
        </label>
        <div className="flex-1" />
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <Button onClick={() => fileInput.current?.click()}>
          <Upload aria-hidden className="size-4" />{' '}
          <span className="sr-only sm:not-sr-only">Upload</span>
        </Button>
        {user?.avatarUrl && (
          <img
            src={user.avatarUrl}
            alt={user.login}
            title={user.login}
            className="size-7 rounded-full"
            referrerPolicy="no-referrer"
          />
        )}
        <Button variant="ghost" onClick={lock} title="Lock (keeps you signed in to GitHub)">
          <Lock aria-hidden className="size-4" />{' '}
          <span className="sr-only sm:not-sr-only">Lock</span>
        </Button>
        <Button
          variant="ghost"
          onClick={() => void logout()}
          title="Sign out of GitHub on this device"
        >
          <LogOut aria-hidden className="size-4" /> <span className="sr-only">Sign out</span>
        </Button>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="Library"
          className="hidden w-56 shrink-0 flex-col gap-0.5 overflow-auto border-r border-zinc-200 p-3 md:flex dark:border-zinc-800"
        >
          <NavItem
            active={view.kind === 'all'}
            onClick={() => changeView({ kind: 'all' })}
            icon={<Images className="size-4" />}
          >
            All files
          </NavItem>
          <NavItem
            active={view.kind === 'favorites'}
            onClick={() => changeView({ kind: 'favorites' })}
            icon={<Heart className="size-4" />}
          >
            Favorites
          </NavItem>
          <NavItem
            active={view.kind === 'trash'}
            onClick={() => changeView({ kind: 'trash' })}
            icon={<Trash2 className="size-4" />}
          >
            Trash{' '}
            {stats.trashCount ? (
              <span className="ml-auto text-xs text-zinc-500">{stats.trashCount}</span>
            ) : null}
          </NavItem>
          <NavItem
            active={view.kind === 'settings'}
            onClick={() => changeView({ kind: 'settings' })}
            icon={<SettingsIcon className="size-4" />}
          >
            Settings
          </NavItem>
          <p className="mt-4 mb-1 px-2 text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            Albums
          </p>
          {albums.map((a) => (
            <NavItem
              key={a.id}
              active={sameView(view, { kind: 'album', id: a.id })}
              onClick={() => changeView({ kind: 'album', id: a.id })}
            >
              <span className="truncate">{a.name}</span>
            </NavItem>
          ))}
          <NewAlbum
            onCreate={(name) =>
              run(lib.createAlbum(ctx, name).then((id) => changeView({ kind: 'album', id })))
            }
          />
          <div className="mt-auto space-y-1 border-t border-zinc-200 pt-3 text-xs text-zinc-500 dark:border-zinc-800">
            <p>
              {stats.files.toLocaleString()} files · {formatBytes(stats.originalBytes)}
            </p>
            <p>
              Stored encrypted: {formatBytes(stats.storedBytes)}
              {stats.originalBytes > stats.storedBytes
                ? ` (saved ${formatBytes(stats.originalBytes - stats.storedBytes)})`
                : ''}
            </p>
          </div>
        </nav>

        <main ref={scrollRef} className="relative min-w-0 flex-1 overflow-auto pb-28">
          {view.kind === 'settings' ? (
            <>
              <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-zinc-200 bg-zinc-50/90 px-4 py-2 backdrop-blur md:hidden dark:border-zinc-800 dark:bg-zinc-950/90">
                <Button variant="ghost" onClick={() => changeView({ kind: 'all' })}>
                  ← Back to files
                </Button>
              </div>
              <Settings lib={L} />
            </>
          ) : (
            <>
              <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50/90 px-4 py-2 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
                {selected.size ? (
                  <SelectionBar
                    count={selected.size}
                    view={view}
                    albums={albums}
                    onClear={clear}
                    onFavorite={(v) => run(lib.setFavorite(ctx, ids, v))}
                    onTrash={() => {
                      run(lib.moveToTrash(ctx, ids), `Moved ${ids.length} to trash`);
                      clear();
                    }}
                    onRestore={() => {
                      run(lib.restore(ctx, ids), `Restored ${ids.length}`);
                      clear();
                    }}
                    onPurge={() => {
                      run(lib.purge(ctx, ids), `Deleted ${ids.length} permanently`);
                      clear();
                    }}
                    onAddToAlbum={(id) => run(lib.addToAlbum(ctx, ids, id), 'Added to album')}
                    onRemoveFromAlbum={() => {
                      if (view.kind === 'album') run(lib.removeFromAlbum(ctx, ids, view.id));
                      clear();
                    }}
                  />
                ) : (
                  <>
                    {/* mobile view switcher */}
                    <select
                      aria-label="View"
                      className={`${inputClass} w-auto md:hidden`}
                      value={view.kind === 'album' ? `album:${view.id}` : view.kind}
                      onChange={(e) => {
                        const v = e.target.value;
                        changeView(
                          v.startsWith('album:')
                            ? { kind: 'album', id: v.slice(6) }
                            : ({ kind: v } as View),
                        );
                      }}
                    >
                      <option value="all">All files</option>
                      <option value="favorites">Favorites</option>
                      <option value="trash">Trash</option>
                      <option value="settings">Settings</option>
                      {albums.map((a) => (
                        <option key={a.id} value={`album:${a.id}`}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                    <h1 className="hidden text-base font-semibold text-zinc-900 md:block dark:text-white">
                      {title}
                    </h1>
                    <span className="text-sm text-zinc-500">{entries.length.toLocaleString()}</span>
                    {currentAlbum && (
                      <AlbumActions
                        name={currentAlbum.name}
                        onRename={(n) => run(lib.renameAlbum(ctx, currentAlbum.id, n))}
                        onDelete={() => {
                          run(
                            lib.deleteAlbum(ctx, currentAlbum.id),
                            'Album deleted (files are kept)',
                          );
                          changeView({ kind: 'all' });
                        }}
                      />
                    )}
                    <div className="flex-1" />
                    <input
                      type="search"
                      aria-label="Search file names"
                      placeholder="Search"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      className={`${inputClass} w-32 sm:hidden`}
                    />
                    <select
                      aria-label="Type"
                      className={`${inputClass} w-auto`}
                      value={kind}
                      onChange={(e) => setKind(e.target.value as KindFilter)}
                    >
                      <option value="all">All types</option>
                      <option value="image">Photos</option>
                      <option value="video">Videos</option>
                      <option value="audio">Audio</option>
                      <option value="document">Documents</option>
                      <option value="other">Other</option>
                    </select>
                    {view.kind === 'trash' && stats.trashCount > 0 && (
                      <ConfirmButton
                        label="Empty trash"
                        confirm="Delete everything in the trash permanently?"
                        onConfirm={() => run(lib.emptyTrash(ctx), 'Trash emptied')}
                      />
                    )}
                  </>
                )}
              </div>
              {view.kind === 'trash' && (
                <p className="px-4 pt-3 text-xs text-zinc-500">
                  Items in the trash are deleted permanently after {lib.TRASH_DAYS} days.
                </p>
              )}
              {entries.length ? (
                <Gallery
                  entries={entries}
                  reader={L.reader}
                  scrollRef={scrollRef}
                  selected={selected}
                  onOpen={(e) => setOpenId(e.id)}
                  onToggle={toggle}
                />
              ) : (
                <Empty
                  view={view}
                  filtered={!!query || kind !== 'all'}
                  onUpload={() => fileInput.current?.click()}
                />
              )}
            </>
          )}
        </main>
      </div>

      {open && (
        <Lightbox
          key={open.id}
          entry={open}
          reader={L.reader}
          streams={L.streams}
          onClose={() => setOpenId(null)}
          onPrev={prevId ? () => setOpenId(prevId) : null}
          onNext={nextId ? () => setOpenId(nextId) : null}
          onFavorite={() => run(lib.setFavorite(ctx, [open.id], !open.favorite))}
          onTrash={() => {
            const next = entries[openIdx + 1] ?? entries[openIdx - 1];
            run(
              open.deletedAt ? lib.purge(ctx, [open.id]) : lib.moveToTrash(ctx, [open.id]),
              open.deletedAt ? 'Deleted permanently' : 'Moved to trash',
            );
            setOpenId(next && next.id !== open.id ? next.id : null);
          }}
        />
      )}

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center border-4 border-dashed border-blue-500 bg-blue-500/10 text-lg font-medium text-blue-700 dark:text-blue-300">
          Drop to encrypt and upload
        </div>
      )}
      {toast && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-zinc-900 px-4 py-2 text-sm text-white shadow-lg dark:bg-white dark:text-zinc-900"
        >
          {toast}
        </div>
      )}
      <UploadPanel uploader={L.uploader} />
    </div>
  );
}

function NavItem({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon?: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm ${active ? 'bg-zinc-200 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-white' : 'text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900'}`}
    >
      {icon}
      {children}
    </button>
  );
}

function NewAlbum({ onCreate }: { onCreate: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  if (!editing)
    return (
      <NavItem
        active={false}
        onClick={() => setEditing(true)}
        icon={<FolderPlus className="size-4" />}
      >
        New album
      </NavItem>
    );
  return (
    <form
      className="px-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onCreate(name);
        setName('');
        setEditing(false);
      }}
    >
      <input
        autoFocus
        aria-label="Album name"
        placeholder="Album name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={() => !name.trim() && setEditing(false)}
        className={inputClass}
      />
    </form>
  );
}

function AlbumActions({
  name,
  onRename,
  onDelete,
}: {
  name: string;
  onRename: (n: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  if (editing)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) onRename(value);
          setEditing(false);
        }}
      >
        <input
          autoFocus
          aria-label="Album name"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={() => setEditing(false)}
          className={`${inputClass} w-48`}
        />
      </form>
    );
  return (
    <>
      <Button
        variant="ghost"
        className="px-2 py-1"
        title="Rename album"
        onClick={() => {
          setValue(name);
          setEditing(true);
        }}
      >
        <Pencil aria-hidden className="size-4" />
      </Button>
      <ConfirmButton
        label="Delete album"
        confirm="Delete this album? The files stay in your vault."
        onConfirm={onDelete}
        subtle
      />
    </>
  );
}

/** Two-step confirm (no browser dialogs). */
function ConfirmButton({
  label,
  confirm,
  onConfirm,
  subtle,
}: {
  label: string;
  confirm: string;
  onConfirm: () => void;
  subtle?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <Button
        variant={subtle ? 'ghost' : 'secondary'}
        className={subtle ? 'px-2 py-1' : ''}
        title={label}
        onClick={() => setAsking(true)}
      >
        {subtle ? <Trash2 aria-hidden className="size-4" /> : label}
      </Button>
    );
  return (
    <span className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300">
      {confirm}
      <Button
        variant="danger"
        className="px-3 py-1"
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        Yes
      </Button>
      <Button variant="ghost" className="px-3 py-1" onClick={() => setAsking(false)}>
        No
      </Button>
    </span>
  );
}

function SelectionBar(p: {
  count: number;
  view: View;
  albums: { id: string; name: string }[];
  onClear: () => void;
  onFavorite: (v: boolean) => void;
  onTrash: () => void;
  onRestore: () => void;
  onPurge: () => void;
  onAddToAlbum: (id: string) => void;
  onRemoveFromAlbum: () => void;
}) {
  return (
    <>
      <Button variant="ghost" className="px-2 py-1" onClick={p.onClear} title="Clear selection">
        <X aria-hidden className="size-4" />
      </Button>
      <span className="text-sm font-medium text-zinc-900 dark:text-white">{p.count} selected</span>
      <div className="flex-1" />
      {p.view.kind === 'trash' ? (
        <>
          <Button variant="secondary" onClick={p.onRestore}>
            <RotateCcw aria-hidden className="size-4" /> Restore
          </Button>
          <ConfirmButton
            label="Delete forever"
            confirm="Delete permanently?"
            onConfirm={p.onPurge}
          />
        </>
      ) : (
        <>
          <Button variant="secondary" onClick={() => p.onFavorite(true)} title="Add to favorites">
            <Heart aria-hidden className="size-4" />
          </Button>
          {p.albums.length > 0 && (
            <select
              aria-label="Add to album"
              className={`${inputClass} w-auto`}
              value=""
              onChange={(e) => e.target.value && p.onAddToAlbum(e.target.value)}
            >
              <option value="">Add to album…</option>
              {p.albums.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          )}
          {p.view.kind === 'album' && (
            <Button variant="secondary" onClick={p.onRemoveFromAlbum}>
              Remove from album
            </Button>
          )}
          <Button variant="secondary" onClick={p.onTrash}>
            <Trash2 aria-hidden className="size-4" /> Trash
          </Button>
        </>
      )}
    </>
  );
}

function Empty({
  view,
  filtered,
  onUpload,
}: {
  view: View;
  filtered: boolean;
  onUpload: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-24 text-center text-zinc-500">
      {filtered ? (
        <p>No files match.</p>
      ) : view.kind === 'trash' ? (
        <p>The trash is empty.</p>
      ) : view.kind === 'favorites' ? (
        <p>Tap the heart on a photo to add it here.</p>
      ) : view.kind === 'album' ? (
        <p>Select files in All files and choose “Add to album”.</p>
      ) : (
        <>
          <Upload aria-hidden className="size-10 text-zinc-400" />
          <p className="text-zinc-700 dark:text-zinc-300">Drop photos, videos or any files here.</p>
          <p className="max-w-sm text-sm">
            They&apos;re encrypted in this browser before upload. GitHub only ever sees
            random-looking blobs.
          </p>
          <Button onClick={onUpload}>
            <Upload aria-hidden className="size-4" /> Choose files
          </Button>
        </>
      )}
    </div>
  );
}
