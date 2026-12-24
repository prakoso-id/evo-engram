import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VaultLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 60_000;
const DEFAULT_POLL_MS = 15;
const MIN_DEAD_PID_GRACE_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseOwnerPid(lockPath: string): number | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const sep = raw.indexOf(':');
    if (sep <= 0) return null;
    const pidStr = raw.slice(0, sep);
    if (!/^\d+$/.test(pidStr)) return null;
    const pid = Number.parseInt(pidStr, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under a different OS user
    return code === 'EPERM';
  }
}

/**
 * Execute `fn` while holding an exclusive cross-process lockfile
 * (`<vault>/.index/vault.lock`). Uses an owner token (`<pid>:<nonce>`) so:
 *   1. Crashed owner processes (`ESRCH` on `process.kill(pid, 0)`) are reclaimed
 *      immediately without waiting for `staleMs`.
 *   2. Alive processes performing heavy writes are protected up to `staleMs` (60s default).
 *   3. `finally` never unlinks a lock reclaimed by another process.
 */
export async function withVaultLock<T>(
  vaultPath: string,
  fn: () => Promise<T> | T,
  options: VaultLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  const lockDir = path.join(vaultPath, '.index');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, 'vault.lock');
  const ownerToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}`;

  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${ownerToken}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;

      // Check for dead owner PID or stale lock safely via atomic rename-then-unlink
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        const ownerPid = ageMs >= MIN_DEAD_PID_GRACE_MS ? parseOwnerPid(lockPath) : null;
        const ownerDead = ownerPid !== null && !isPidAlive(ownerPid);

        if (ownerDead || ageMs >= staleMs) {
          const claimPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.renameSync(lockPath, claimPath);
            fs.rmSync(claimPath, { force: true });
          } catch {
            // Another process already claimed or released the lock
          }
          continue;
        }
      } catch {
        // Lock was just released between openSync and statSync; retry immediately
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for vault lock after ${timeoutMs}ms: ${lockPath}`);
      }

      attempt++;
      const jitter = Math.floor(Math.random() * 10);
      await sleep(Math.min(pollMs * Math.min(attempt, 5) + jitter, 100));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = fs.readFileSync(lockPath, 'utf8').trim();
      if (current === ownerToken) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock already removed or unreadable
    }
  }
}
