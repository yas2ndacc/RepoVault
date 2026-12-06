import type { FileEntry } from '@repovault/core';
import { File as FileIcon, FileText, Film, Image as ImageIcon, Music } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { VaultReader } from '../vault/reader';

export function KindIcon({ e, className = 'size-8' }: { e: FileEntry; className?: string }) {
  const Icon =
    e.kind === 'image'
      ? ImageIcon
      : e.kind === 'video'
        ? Film
        : e.kind === 'audio'
          ? Music
          : e.kind === 'document'
            ? FileText
            : FileIcon;
  return <Icon aria-hidden className={className} />;
}

/** A decrypted thumbnail, or a type icon while loading / when there is none. */
export function Thumb({ e, reader }: { e: FileEntry; reader: VaultReader }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (e.thumb) {
      reader.imageUrl(e).then(
        (u) => live && setUrl(u),
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [e, reader]);
  if (url) return <img src={url} alt="" draggable={false} className="size-full object-cover" />;
  return (
    <div className="flex size-full flex-col items-center justify-center gap-1 bg-zinc-100 p-2 text-zinc-400 dark:bg-zinc-800">
      <KindIcon e={e} />
      {!e.thumb && (
        <span className="line-clamp-2 text-center text-[11px] break-all text-zinc-500">
          {e.name}
        </span>
      )}
    </div>
  );
}
