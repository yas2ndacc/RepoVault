/**
 * Error taxonomy. Messages never contain key material, plaintext, file names or passphrases.
 * UI code switches on `code`, not on message text.
 */
export type ErrorCode = 'wrong_key' | 'integrity' | 'format' | 'unsupported' | 'invalid_argument';

export class RepoVaultError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The passphrase or recovery key doesn't open this vault. Expected user error. */
export class WrongKeyError extends RepoVaultError {
  constructor(message = 'wrong passphrase or recovery key') {
    super('wrong_key', message);
  }
}

/** Authentication failed or a bound header field mismatched: tampered, swapped or truncated data. */
export class IntegrityError extends RepoVaultError {
  constructor(message: string) {
    super('integrity', message);
  }
}

/** Bytes or JSON aren't in a shape this version understands. */
export class FormatError extends RepoVaultError {
  constructor(message: string) {
    super('format', message);
  }
}

/** Well-formed but from a newer/unknown version or algorithm. */
export class UnsupportedError extends RepoVaultError {
  constructor(message: string) {
    super('unsupported', message);
  }
}

export class InvalidArgumentError extends RepoVaultError {
  constructor(message: string) {
    super('invalid_argument', message);
  }
}
