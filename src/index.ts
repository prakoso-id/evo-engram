#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createLogger } from './logger.js';
import { createEvoEngramServer } from './mcp/server.js';

const log = createLogger('cli');

/**
 * Resolve vault path with priority:
 *   1. CLI flag `--vault <path>` or `--vault=<path>`
 *   2. Environment variable `EVO_ENGRAM_VAULT`
 *   3. Default `<cwd>/.evo-engram`
 */
export function resolveVaultPath(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--vault') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--vault requires a path argument');
      }
      return path.resolve(cwd, next);
    }
    if (arg.startsWith('--vault=')) {
      const val = arg.slice('--vault='.length);
      if (!val) throw new Error('--vault= requires a non-empty path argument');
      return path.resolve(cwd, val);
    }
  }

  if (env.EVO_ENGRAM_VAULT && env.EVO_ENGRAM_VAULT.trim().length > 0) {
    return path.resolve(cwd, env.EVO_ENGRAM_VAULT.trim());
  }

  return path.resolve(cwd, '.evo-engram');
}

export async function main(): Promise<void> {
  const vaultPath = resolveVaultPath();
  const { server, close } = createEvoEngramServer(vaultPath);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // ignore
    }
    close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', () => {
    close();
  });

  log.info({ vaultPath }, 'Starting evo-engram MCP server on stdio');
  await server.connect(transport);
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((err) => {
    log.fatal({ err }, 'evo-engram server failed');
    process.exit(1);
  });
}
