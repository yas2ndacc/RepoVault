"""decrypt.py --vault <cloned index repo> --data <cloned data repos...> --out <dir>

Restores every file of a RepoVault vault with its original name, organised as
<out>/files/YYYY/MM/<name>, plus <out>/manifest.json (names, dates, albums, favorites).
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import sys
from pathlib import Path

from .core import FormatError, IntegrityError, Vault, WrongKeyError, unlock

UNSAFE = set('\\/:*?"<>|')


def safe_name(name: str) -> str:
    cleaned = "".join("_" if (ord(ch) < 32 or ch in UNSAFE) else ch for ch in name).strip(" .")
    return cleaned or "file"


def unique(path: Path, used: set[str]) -> Path:
    candidate, n = path, 2
    while str(candidate).lower() in used or candidate.exists():
        candidate = path.with_name(f"{path.stem} ({n}){path.suffix}")
        n += 1
    used.add(str(candidate).lower())
    return candidate


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="decrypt.py", description="Decrypt a cloned RepoVault vault offline.")
    ap.add_argument("--vault", required=True, help="clone of <prefix>-index (contains vault.json)")
    ap.add_argument("--data", nargs="+", required=True, help="clones of <prefix>-data-NNNN")
    ap.add_argument("--out", required=True, help="output directory (created)")
    ap.add_argument("--recovery-key", action="store_true", help="unlock with the recovery key instead of the passphrase")
    ap.add_argument("--include-trash", action="store_true", help="also restore files in the trash")
    args = ap.parse_args(argv)

    vault_json = Vault.read_vault_json(args.vault)
    env = os.environ.get("REPOVAULT_RECOVERY_KEY" if args.recovery_key else "REPOVAULT_PASSPHRASE")
    secret = env if env is not None else getpass.getpass("Recovery key: " if args.recovery_key else "Passphrase: ")
    try:
        dek = unlock(vault_json, **({"recovery_key": secret} if args.recovery_key else {"passphrase": secret}))
    except WrongKeyError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    except (FormatError, IntegrityError) as e:
        print(f"error: vault.json: {e}", file=sys.stderr)
        return 3

    v = Vault(args.vault, args.data, dek)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    albums = {a["id"]: a["name"] for a in v.albums()}
    used: set[str] = set()
    index, failed = [], 0
    entries = sorted(v.files(), key=lambda e: (e.get("capturedAt") or e["uploadedAt"], e["id"]))
    for e in entries:
        if e.get("deletedAt") and not args.include_trash:
            continue
        when = (e.get("capturedAt") or e["uploadedAt"])[:7].split("-")
        target = unique(out / "files" / when[0] / when[1] / safe_name(e["name"]), used)
        target.parent.mkdir(parents=True, exist_ok=True)
        h = hashlib.sha256()
        tmp = target.with_name(target.name + ".part")
        try:
            with tmp.open("wb") as f:
                for chunk in v.read_file(e):
                    h.update(chunk)
                    f.write(chunk)
            # sha256 is of the original upload; Space Saver (transform.lossy) stores a re-encoded copy.
            if not e["transform"].get("lossy") and e.get("sha256") and h.hexdigest() != e["sha256"]:
                raise IntegrityError("content hash mismatch")
            tmp.replace(target)
        except (IntegrityError, FormatError, FileNotFoundError) as err:
            tmp.unlink(missing_ok=True)
            failed += 1
            print(f"FAILED {e['name']}: {err}", file=sys.stderr)
            continue
        index.append(
            {
                "path": str(target.relative_to(out)),
                "name": e["name"],
                "size": e["size"],
                "mime": e["mime"],
                "capturedAt": e.get("capturedAt"),
                "uploadedAt": e["uploadedAt"],
                "favorite": e.get("favorite", False),
                "albums": [albums[a] for a in e.get("albumIds", []) if a in albums],
                "inTrash": bool(e.get("deletedAt")),
            }
        )
        print(f"ok  {target.relative_to(out)}")
    (out / "manifest.json").write_text(json.dumps({"albums": sorted(albums.values()), "files": index}, indent=2, ensure_ascii=False))
    print(f"\n{len(index)} file(s) restored to {out}" + (f", {failed} failed" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
