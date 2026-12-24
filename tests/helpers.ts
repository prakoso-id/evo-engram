import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createTempVault(prefix = 'evo-engram-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function cleanupTempVault(vaultPath: string): void {
  fs.rmSync(vaultPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
