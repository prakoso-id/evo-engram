import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SimService } from '../sim/sim-service.js';
import { generateEvolutionReport, renderEvolutionReport } from '../sim/sim-report.js';
import { LayeredVaultHub, type LayeredMemoryQueryResult } from '../vault/layered.js';
import { VaultSync } from '../vault/sync.js';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fixed?: boolean;
}

export interface DoctorReport {
  vaultPath: string;
  healthy: boolean;
  checks: DoctorCheck[];
}

export async function runCliSearch(options: {
  vaultPath: string;
  globalVaultPath?: string;
  query: string;
  limit?: number;
}): Promise<LayeredMemoryQueryResult> {
  const hub = new LayeredVaultHub(options.vaultPath, {
    globalVaultPath: options.globalVaultPath,
  });
  try {
    return await hub.query({
      query: options.query,
      limit: options.limit ?? 8,
    });
  } finally {
    hub.close();
  }
}

export function formatCliSearch(query: string, result: LayeredMemoryQueryResult): string {
  const lines = [
    `evo-engram search: "${query}" (task_type=${result.task_type}, tokens=${result.total_tokens})`,
  ];

  if (result.memories.length === 0) {
    lines.push('  No matching memories found.');
  } else {
    lines.push(`  Memories (${result.memories.length}):`);
    for (const m of result.memories) {
      const tags = m.tags.length > 0 ? ` [${m.tags.join(', ')}]` : '';
      lines.push(
        `    - (${m.score.toFixed(3)}) [${m.scope}/${m.category}] ${m.id}${tags}: ${m.content.replace(/\s+/g, ' ')}`,
      );
    }
  }

  if (result.strategies.length > 0) {
    lines.push(`  Strategies (${result.strategies.length}):`);
    for (const s of result.strategies) {
      lines.push(
        `    - (eff=${s.effectiveness.toFixed(2)}) [${s.scope}/${s.domain}] ${s.id}: ${s.pattern}`,
      );
    }
  }

  if (result.conflicts.length > 0) {
    lines.push(`  Active Conflicts (${result.conflicts.length}):`);
    for (const c of result.conflicts) {
      lines.push(`    - [${c.scope}/${c.status}] ${c.id}: ${c.topic}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function runDoctor(options: {
  vaultPath: string;
  fix?: boolean;
}): DoctorReport {
  const vaultAbs = path.resolve(options.vaultPath);
  const fix = options.fix ?? false;
  const checks: DoctorCheck[] = [];

  // 1. Node version check
  const parts = process.versions.node.split('.');
  const major = Number.parseInt(parts[0] ?? '0', 10);
  const minor = Number.parseInt(parts[1] ?? '0', 10);
  const nodeOk = major > 22 || (major === 22 && minor >= 15);
  checks.push({
    name: 'node_version',
    status: nodeOk ? 'ok' : 'fail',
    detail: `Node.js v${process.versions.node} (requires >=22.15.0)`,
  });

  // 2. SQLite FTS5 probe
  try {
    const mem = new DatabaseSync(':memory:');
    mem.exec("CREATE VIRTUAL TABLE _fts_probe USING fts5(x, tokenize='porter unicode61');");
    mem.close();
    checks.push({
      name: 'sqlite_fts5',
      status: 'ok',
      detail: 'Built-in node:sqlite FTS5 (porter unicode61) available',
    });
  } catch (err) {
    checks.push({
      name: 'sqlite_fts5',
      status: 'fail',
      detail: `FTS5 unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 3. Vault directory & .gitignore
  const vaultExists = fs.existsSync(vaultAbs);
  if (!vaultExists) {
    checks.push({
      name: 'vault_exists',
      status: 'warn',
      detail: `Vault directory does not exist yet: ${vaultAbs}`,
    });
    return {
      vaultPath: vaultAbs,
      healthy: checks.every((c) => c.status !== 'fail'),
      checks,
    };
  }

  const gitignorePath = path.join(vaultAbs, '.gitignore');
  const hasIgnore =
    fs.existsSync(gitignorePath) &&
    fs
      .readFileSync(gitignorePath, 'utf8')
      .split('\n')
      .some((l) => l.trim() === '.index/');
  if (hasIgnore) {
    checks.push({
      name: 'gitignore',
      status: 'ok',
      detail: '.gitignore excludes .index/ SQLite cache',
    });
  } else if (fix) {
    const syncTmp = new VaultSync(vaultAbs);
    try {
      syncTmp.ensureLayout();
    } finally {
      syncTmp.close();
    }
    checks.push({
      name: 'gitignore',
      status: 'ok',
      detail: 'Added .index/ to vault .gitignore',
      fixed: true,
    });
  } else {
    checks.push({
      name: 'gitignore',
      status: 'warn',
      detail: 'Missing .index/ entry in vault .gitignore (run with --fix)',
    });
  }

  // 4. Stale lock detection
  const lockPath = path.join(vaultAbs, '.index', '.lock');
  if (fs.existsSync(lockPath)) {
    const rawLock = fs.readFileSync(lockPath, 'utf8').trim();
    const pid = Number.parseInt(rawLock.split(':')[0] ?? '', 10);
    const alive = isProcessAlive(pid);
    if (!alive) {
      if (fix) {
        fs.rmSync(lockPath, { force: true });
        checks.push({
          name: 'vault_lock',
          status: 'ok',
          detail: `Removed stale lock file (dead pid ${pid || 'unknown'})`,
          fixed: true,
        });
      } else {
        checks.push({
          name: 'vault_lock',
          status: 'warn',
          detail: `Stale lock file detected at ${lockPath} (dead pid ${pid || 'unknown'}; run with --fix)`,
        });
      }
    } else {
      checks.push({
        name: 'vault_lock',
        status: 'ok',
        detail: `Active lock held by running pid ${pid}`,
      });
    }
  } else {
    checks.push({
      name: 'vault_lock',
      status: 'ok',
      detail: 'No stale lock files',
    });
  }

  // 5. Sync, YAML integrity, broken related_ids, active conflicts, thrashing
  const sync = new VaultSync(vaultAbs);
  try {
    const warnings = fix ? sync.rebuildIndex() : sync.ensureSynced();
    checks.push({
      name: 'markdown_sync',
      status: warnings.length === 0 ? 'ok' : 'warn',
      detail:
        warnings.length === 0
          ? 'All Markdown YAML frontmatter parsed cleanly'
          : `${warnings.length} malformed Markdown file(s): ${warnings.map((w) => path.basename(w.filePath)).join(', ')}`,
      fixed: fix && warnings.length === 0 ? true : undefined,
    });

    const allMems = sync.db.getAllMemories({ includeArchived: true });
    const idSet = new Set(allMems.map((m) => m.id));
    const danglingLinks: string[] = [];
    for (const m of allMems) {
      for (const rel of m.related_ids ?? []) {
        if (!idSet.has(rel)) {
          danglingLinks.push(`${m.id}->${rel}`);
        }
      }
    }
    checks.push({
      name: 'concept_graph',
      status: danglingLinks.length === 0 ? 'ok' : 'warn',
      detail:
        danglingLinks.length === 0
          ? `Concept graph healthy across ${allMems.length} memories`
          : `${danglingLinks.length} dangling related_ids link(s): ${danglingLinks.slice(0, 5).join(', ')}`,
    });

    const counts = sync.db.getCounts();
    checks.push({
      name: 'active_conflicts',
      status: counts.active_conflicts === 0 ? 'ok' : 'warn',
      detail: `${counts.active_conflicts} active conflict(s) (${counts.conflicts} total)`,
    });

    const sim = new SimService(sync);
    const thrashing = sim.getThrashingProblems();
    checks.push({
      name: 'sim_thrashing',
      status: thrashing.length === 0 ? 'ok' : 'warn',
      detail:
        thrashing.length === 0
          ? `No thrashing SIM problems across ${counts.sim_runs} run(s)`
          : `${thrashing.length} thrashing problem(s): ${thrashing.map((t) => `${t.run_id}:${t.problem_id}`).join(', ')}`,
    });
  } finally {
    sync.close();
  }

  return {
    vaultPath: vaultAbs,
    healthy: checks.every((c) => c.status !== 'fail'),
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    `evo-engram doctor (${report.vaultPath}) — ${report.healthy ? 'HEALTHY' : 'ISSUES FOUND'}`,
  ];
  for (const c of report.checks) {
    const tag = c.status === 'ok' ? 'OK  ' : c.status === 'warn' ? 'WARN' : 'FAIL';
    const suffix = c.fixed ? ' [fixed]' : '';
    lines.push(`  [${tag}] ${c.name}: ${c.detail}${suffix}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runSimReportCli(options: {
  vaultPath: string;
  write?: boolean;
}): Promise<{
  vaultPath: string;
  runs: number;
  problems: number;
  thrashing: ReturnType<SimService['getThrashingProblems']>;
  markdown: string;
  writtenPath?: string;
}> {
  const sync = new VaultSync(options.vaultPath);
  try {
    sync.ensureLayout();
    sync.ensureSynced();
    const sim = new SimService(sync);
    const thrashing = sim.getThrashingProblems();
    const counts = sync.db.getCounts();

    if (options.write) {
      const generated = await generateEvolutionReport(sim, sync.vaultPath);
      return {
        vaultPath: sync.vaultPath,
        runs: counts.sim_runs,
        problems: counts.sim_problems,
        thrashing,
        markdown: generated.markdown,
        writtenPath: generated.path,
      };
    }

    const rendered = renderEvolutionReport(sim, sync.vaultPath);
    return {
      vaultPath: sync.vaultPath,
      runs: counts.sim_runs,
      problems: counts.sim_problems,
      thrashing,
      markdown: rendered.markdown,
    };
  } finally {
    sync.close();
  }
}
