import pino from 'pino';

const level = process.env.VITEST
  ? 'silent'
  : (process.env.EVO_ENGRAM_LOG_LEVEL ?? 'warn');

/**
 * Logger strictly bound to stderr (fd 2) so MCP stdio JSON-RPC on stdout
 * is never corrupted by diagnostic output.
 */
export const logger = pino(
  {
    name: 'evo-engram',
    level,
  },
  pino.destination({ fd: 2, sync: false }),
);

export function createLogger(component: string) {
  return logger.child({ component });
}
