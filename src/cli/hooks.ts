import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConflictService } from '../memory/conflict-service.js';
import { MemoryService } from '../memory/memory-service.js';
import { StrategyService } from '../memory/strategy-service.js';
import { SimService } from '../sim/sim-service.js';
import { atomicWriteFile } from '../vault/markdown.js';
import { VaultSync } from '../vault/sync.js';

export type HookTarget = 'claude' | 'cursor' | 'opencode';

export interface ParsedTestSignal {
  runner: string;
  command: string;
  passed: number;
  failed: number;
  total: number;
  succeeded: boolean;
}

const TEST_CMD_PATTERNS: Array<{ runner: string; re: RegExp }> = [
  { runner: 'vitest', re: /\bvitest\b/i },
  { runner: 'jest', re: /\bjest\b/i },
  { runner: 'pytest', re: /\bpytest\b/i },
  { runner: 'cargo-test', re: /\bcargo\s+test\b/i },
  { runner: 'go-test', re: /\bgo\s+test\b/i },
  { runner: 'bun-test', re: /\bbun\s+test\b/i },
  { runner: 'node-test', re: /\bnode\s+--test\b/i },
  { runner: 'npm-test', re: /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/i },
];

export function parseTestRunSignal(
  command: string,
  output: string,
  exitCode?: number,
): ParsedTestSignal | null {
  const matched = TEST_CMD_PATTERNS.find((p) => p.re.test(command));
  if (!matched) return null;

  let passed = 0;
  let failed = 0;

  // Match Vitest/Jest/Pytest/Cargo/Node test count summaries
  const passMatches = [
    /Tests\s+(?:\d+\s+failed\s*\|\s*)?(\d+)\s+passed/i,
    /(\d+)\s+passed/i,
    /pass\s+(\d+)/i,
  ];
  const failMatches = [
    /Tests\s+(\d+)\s+failed/i,
    /(\d+)\s+failed/i,
    /fail\s+(\d+)/i,
  ];

  for (const re of passMatches) {
    const m = output.match(re);
    if (m) {
      passed = Number.parseInt(m[1]!, 10);
      break;
    }
  }
  for (const re of failMatches) {
    const m = output.match(re);
    if (m) {
      failed = Number.parseInt(m[1]!, 10);
      break;
    }
  }

  const total = passed + failed;
  const succeeded = exitCode !== undefined ? exitCode === 0 && failed === 0 : failed === 0 && passed > 0;

  return {
    runner: matched.runner,
    command: command.trim().slice(0, 160),
    passed,
    failed,
    total,
    succeeded,
  };
}

function readJsonOrEmpty(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function initAgentHooks(options: {
  dir: string;
  targets: HookTarget[];
  vaultPath?: string;
  global?: boolean;
  homeDir?: string;
  commandBin?: string;
}): { updatedFiles: string[] } {
  const baseDir = path.resolve(options.dir);
  const homeDir = options.homeDir ?? os.homedir();
  const binPrefix = options.commandBin ? options.commandBin : 'npx -y evo-engram';
  const vaultFlag = options.vaultPath ? ` --vault "${options.vaultPath}"` : '';
  const postToolCmd = `${binPrefix} hook-capture --event post-tool${vaultFlag}`;
  const stopCmd = `${binPrefix} hook-capture --event stop${vaultFlag}`;
  const updatedFiles: string[] = [];

  for (const target of Array.from(new Set(options.targets))) {
    if (target === 'claude') {
      const filePath = options.global
        ? path.join(homeDir, '.claude', 'settings.json')
        : path.join(baseDir, '.claude', 'settings.local.json');
      if (options.global && fs.existsSync(filePath)) {
        fs.copyFileSync(filePath, `${filePath}.bak`);
      }
      const cfg = readJsonOrEmpty(filePath);
      const hooks =
        cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)
          ? { ...(cfg.hooks as Record<string, unknown>) }
          : {};

      const ensureClaudeHook = (
        key: string,
        entry: Record<string, unknown>,
        marker: string,
      ) => {
        const list = Array.isArray(hooks[key]) ? [...(hooks[key] as unknown[])] : [];
        if (!JSON.stringify(list).includes(marker)) {
          list.push(entry);
        }
        hooks[key] = list;
      };

      ensureClaudeHook(
        'PostToolUse',
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: postToolCmd }],
        },
        'evo-engram hook-capture --event post-tool',
      );
      ensureClaudeHook(
        'Stop',
        {
          hooks: [{ type: 'command', command: stopCmd }],
        },
        'evo-engram hook-capture --event stop',
      );

      cfg.hooks = hooks;
      atomicWriteFile(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
      updatedFiles.push(filePath);
    } else if (target === 'cursor') {
      const filePath = path.join(baseDir, '.cursor', 'hooks.json');
      const cfg = readJsonOrEmpty(filePath);
      const hooks =
        cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)
          ? { ...(cfg.hooks as Record<string, unknown>) }
          : {};

      const ensureCursorHook = (key: string, command: string, marker: string) => {
        const list = Array.isArray(hooks[key]) ? [...(hooks[key] as unknown[])] : [];
        if (!JSON.stringify(list).includes(marker)) {
          list.push({ command });
        }
        hooks[key] = list;
      };

      ensureCursorHook('afterShellExecution', postToolCmd, 'evo-engram hook-capture --event post-tool');
      ensureCursorHook('stop', stopCmd, 'evo-engram hook-capture --event stop');
      cfg.version = cfg.version ?? 1;
      cfg.hooks = hooks;
      atomicWriteFile(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
      updatedFiles.push(filePath);
    } else if (target === 'opencode') {
      const filePath = options.global
        ? path.join(homeDir, '.config', 'opencode', 'plugins', 'evo-engram-hook.js')
        : path.join(baseDir, '.opencode', 'plugins', 'evo-engram-hook.js');
      const spawnBin = options.commandBin ? JSON.stringify(options.commandBin) : "'npx'";
      const spawnPrefixArgs = options.commandBin ? [] : ['-y', 'evo-engram'];
      const vaultArgs = options.vaultPath ? ['--vault', options.vaultPath] : [];
      const pluginSource = `// Auto-generated by evo-engram init-hooks
import { spawnSync } from 'node:child_process';

function notifyEvoEngram(event, payload) {
  try {
    spawnSync(${spawnBin}, [${[...spawnPrefixArgs.map((a) => JSON.stringify(a)), "'hook-capture'", "'--event'", 'event', ...vaultArgs.map((a) => JSON.stringify(a))].join(', ')}], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 5000,
    });
  } catch {
    // non-fatal hook
  }
}

export default async function evoEngramPlugin() {
  return {
    'tool.execute.after': async (input, output) => {
      if (input?.tool === 'bash' || input?.tool === 'shell') {
        notifyEvoEngram('post-tool', {
          tool_name: input.tool,
          tool_input: input.args ?? {},
          tool_response: output ?? {},
        });
      }
    },
    'session.idle': async () => {
      notifyEvoEngram('stop', {});
    },
  };
}
`;
      atomicWriteFile(filePath, pluginSource);
      updatedFiles.push(filePath);
    }
  }

  return { updatedFiles };
}

export interface HookCaptureResult {
  event: 'post-tool' | 'stop';
  captured: boolean;
  action: 'sim_outcome_recorded' | 'failure_memory_stored' | 'pending_reminder' | 'ignored';
  signal?: ParsedTestSignal;
  details?: Record<string, unknown>;
  systemMessage?: string;
}

export async function processHookCapture(options: {
  vaultPath: string;
  event: 'post-tool' | 'stop';
  payload: Record<string, unknown>;
}): Promise<HookCaptureResult> {
  const sync = new VaultSync(options.vaultPath);
  try {
    sync.ensureLayout();
    sync.ensureSynced();
    const sim = new SimService(sync);

    if (options.event === 'stop') {
      const pendingCount = sim.getPendingAttemptsCount();
      const thrashing = sim.getThrashingProblems();
      if (pendingCount > 0 || thrashing.length > 0) {
        const msgParts: string[] = [];
        if (pendingCount > 0) {
          msgParts.push(
            `${pendingCount} pending SIM attempt(s) still open — record outcomes via sim_record_outcome before ending the session.`,
          );
        }
        if (thrashing.length > 0) {
          msgParts.push(
            `Active SIM thrashing alert(s): ${thrashing.map((t) => `${t.run_id}:${t.problem_id}`).join(', ')}.`,
          );
        }
        return {
          event: 'stop',
          captured: true,
          action: 'pending_reminder',
          details: { pending_attempts: pendingCount, thrashing_problems: thrashing },
          systemMessage: `[evo-engram] ${msgParts.join(' ')}`,
        };
      }
      return { event: 'stop', captured: false, action: 'ignored' };
    }

    // post-tool event: extract command + output across Claude / Cursor / OpenCode schemas
    const toolInput =
      options.payload.tool_input && typeof options.payload.tool_input === 'object'
        ? (options.payload.tool_input as Record<string, unknown>)
        : {};
    const toolResponse =
      options.payload.tool_response && typeof options.payload.tool_response === 'object'
        ? (options.payload.tool_response as Record<string, unknown>)
        : {};

    const command = String(
      toolInput.command ?? options.payload.command ?? toolInput.cmd ?? '',
    );
    const stdout = String(
      toolResponse.stdout ??
        toolResponse.output ??
        options.payload.output ??
        options.payload.stdout ??
        '',
    );
    const stderr = String(toolResponse.stderr ?? options.payload.stderr ?? '');
    const combinedOutput = `${stdout}\n${stderr}`.trim();
    const exitCodeRaw =
      toolResponse.exit_code ??
      toolResponse.exitCode ??
      options.payload.exit_code ??
      options.payload.exitCode;
    const exitCode = typeof exitCodeRaw === 'number' ? exitCodeRaw : undefined;

    const signal = parseTestRunSignal(command, combinedOutput, exitCode);
    if (!signal) {
      return { event: 'post-tool', captured: false, action: 'ignored' };
    }

    // If there is a pending SIM attempt in the latest run, close it automatically
    const allProblems = sync.db.getAllSimProblems(false);
    let latestPending: { runId: string; problemId: string; attemptId: string; ts: string } | null = null;
    for (const p of allProblems) {
      for (const a of p.attempts) {
        if (a.status === 'pending') {
          if (!latestPending || a.timestamp >= latestPending.ts) {
            latestPending = {
              runId: p.run_id,
              problemId: p.id,
              attemptId: a.attempt_id,
              ts: a.timestamp,
            };
          }
        }
      }
    }

    if (latestPending) {
      const total = Math.max(signal.total, signal.passed);
      const outcome = await sim.recordOutcome({
        run_id: latestPending.runId,
        problem_id: latestPending.problemId,
        attempt_id: latestPending.attemptId,
        fixed: signal.succeeded ? [signal.runner] : [],
        missed: signal.succeeded ? [] : [signal.runner],
        passed: signal.passed,
        total,
        accepted: signal.succeeded,
      });
      return {
        event: 'post-tool',
        captured: true,
        action: 'sim_outcome_recorded',
        signal,
        details: {
          run_id: latestPending.runId,
          problem_id: latestPending.problemId,
          attempt_id: latestPending.attemptId,
          thrashing: outcome.thrashing,
        },
        systemMessage: `[evo-engram] Auto-recorded SIM outcome for ${latestPending.runId}:${latestPending.problemId} (${signal.runner}: ${signal.passed}/${total} passed, accepted=${signal.succeeded}).`,
      };
    }

    // Otherwise, if a test run FAILED, store a compact technical observation so future agents don't repeat it
    if (!signal.succeeded) {
      const memories = new MemoryService(
        sync,
        new StrategyService(sync),
        new ConflictService(sync),
      );
      const snippet = combinedOutput
        .split(/\r?\n/)
        .filter((l) => /FAIL|Error|AssertionError|✗|×/i.test(l))
        .slice(0, 3)
        .join(' | ')
        .slice(0, 240);
      const content = `Test failure captured (${signal.runner}): \`${signal.command}\` failed (${signal.failed} failed, ${signal.passed} passed)${snippet ? ` — ${snippet}` : ''}`;
      const stored = await memories.store({
        content,
        category: 'technical',
        importance: 0.72,
        source: 'agent',
        role: 'qa',
        tags: ['test-failure', signal.runner, 'auto-captured'],
        aliases: ['failing test', 'regression', signal.runner],
      });
      return {
        event: 'post-tool',
        captured: true,
        action: 'failure_memory_stored',
        signal,
        details: { memory_id: stored.id ?? stored.existing_id, stored: stored.stored },
        systemMessage: `[evo-engram] Captured ${signal.runner} test failure (${signal.failed} failed) to local vault.`,
      };
    }

    return { event: 'post-tool', captured: false, action: 'ignored', signal };
  } finally {
    sync.close();
  }
}
