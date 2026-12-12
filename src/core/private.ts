import fs from 'node:fs';

/**
 * The audit log and the saved sign-ins hold work email text and tokens, so only this user may open them.
 * Both helpers also tighten a folder or file that an older version left readable by others.
 * Windows keeps a user's profile folders private already, and has no such modes.
 */
const POSIX = process.platform !== 'win32';

/** A folder only this user can open. */
export function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (POSIX) fs.chmodSync(dir, 0o700);
}

/** A file only this user can read, if it exists. */
export function privateFile(file: string): void {
  if (POSIX && fs.existsSync(file)) fs.chmodSync(file, 0o600);
}
