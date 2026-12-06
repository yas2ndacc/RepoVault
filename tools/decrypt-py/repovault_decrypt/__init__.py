"""RepoVault offline decryptor: reference implementation of docs/FORMAT.md (version 1)."""

FORMAT_NAME = "repovault"
FORMAT_VERSION = 1
RVC1_MAGIC = b"RVC1"

from .core import (  # noqa: E402
    FormatError,
    IntegrityError,
    WrongKeyError,
    Vault,
    decrypt_chunk,
    open_manifest_object,
    open_pack_record,
    parse_recovery_key,
    unlock,
)

__all__ = [
    "FORMAT_NAME",
    "FORMAT_VERSION",
    "RVC1_MAGIC",
    "FormatError",
    "IntegrityError",
    "WrongKeyError",
    "Vault",
    "decrypt_chunk",
    "open_manifest_object",
    "open_pack_record",
    "parse_recovery_key",
    "unlock",
]
