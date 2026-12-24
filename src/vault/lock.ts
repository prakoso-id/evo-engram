import fs from 'node:fs';
import path from 'node:path';

export interface VaultLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_POLL_MS = 15;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute `fn` while holding an exclusive cross-process lockfile
 * (`<vault>/.index/vault.lock`). Automatically recovers stale locks older
 * than `staleMs` (default 10s).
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

  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;

      // Check for stale lock
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs >= staleMs) {
          fs.rmSync(lockPath, { force: true });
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
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore release failure
    }
  }
}
