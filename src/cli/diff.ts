import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseMarkdownDoc } from '../vault/markdown.js';

export interface VaultDiffEntry {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  relPath: string;
  kind: string;
  entityId: string;
  summary: string;
}

export interface VaultDiffReport {
  vaultPath: string;
  repoRoot: string;
  ref: string;
  entries: VaultDiffEntry[];
  counts: {
    added: number;
    modified: number;
    deleted: number;
    byKind: Record<string, number>;
  };
}

function runGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function summarizeDoc(raw: string): { kind: string; entityId: string; summary: string } {
  try {
    const { frontmatter, body } = parseMarkdownDoc<Record<string, unknown>>(raw);
    const kind = String(frontmatter.kind ?? 'unknown');
    const entityId = String(frontmatter.id ?? 'unknown');
    if (kind === 'memory') {
      const cat = String(frontmatter.category ?? 'general');
      const preview = body.replace(/\s+/g, ' ').slice(0, 90);
      return { kind, entityId, summary: `[${cat}] ${preview}` };
    }
    if (kind === 'strategy') {
      const domain = String(frontmatter.domain ?? 'general');
      const eff = Number(frontmatter.effectiveness ?? 0.5).toFixed(2);
      return { kind, entityId, summary: `[${domain}, eff=${eff}] ${body.replace(/\s+/g, ' ').slice(0, 80)}` };
    }
    if (kind === 'hypothesis') {
      return {
        kind,
        entityId,
        summary: `[${String(frontmatter.status ?? 'open')}] ${String(frontmatter.topic ?? '')}`,
      };
    }
    if (kind === 'sim_run') {
      return {
        kind,
        entityId,
        summary: `SIM run (${String(frontmatter.domain ?? '')} / ${String(frontmatter.policy_model ?? '')})`,
      };
    }
    if (kind === 'sim_problem') {
      const attempts = Array.isArray(frontmatter.attempts) ? frontmatter.attempts.length : 0;
      return {
        kind,
        entityId: `${String(frontmatter.run_id ?? '')}:${entityId}`,
        summary: `${String(frontmatter.name ?? '')} (${String(frontmatter.status ?? 'active')}, ${attempts} attempts)`,
      };
    }
    return { kind, entityId, summary: body.replace(/\s+/g, ' ').slice(0, 80) };
  } catch {
    return { kind: 'markdown', entityId: 'n/a', summary: '(unparseable or non-frontmatter markdown)' };
  }
}

export function computeVaultDiff(options: {
  vaultPath: string;
  ref?: string;
}): VaultDiffReport {
  const rawVaultAbs = path.resolve(options.vaultPath);
  if (!fs.existsSync(rawVaultAbs)) {
    throw new Error(`Vault directory does not exist: ${rawVaultAbs}`);
  }
  const vaultAbs = fs.realpathSync.native(rawVaultAbs);

  let repoRoot: string;
  let vaultRelToRepo: string;
  try {
    const rawRoot = runGit(['rev-parse', '--show-toplevel'], vaultAbs).trim();
    repoRoot = fs.realpathSync.native(path.resolve(rawRoot));
    const prefix = runGit(['rev-parse', '--show-prefix'], vaultAbs).trim().replace(/\/+$/, '');
    vaultRelToRepo = prefix || '.';
  } catch {
    throw new Error(`Vault path is not inside a Git repository: ${vaultAbs}`);
  }

  const ref = options.ref?.trim() || 'HEAD';

  const entries: VaultDiffEntry[] = [];
  const seen = new Set<string>();

  // 1. Tracked changes compared against ref (if ref exists in git)
  let hasRef = true;
  try {
    runGit(['rev-parse', '--verify', ref], repoRoot);
  } catch {
    hasRef = false;
  }

  if (hasRef) {
    const out = runGit(['diff', '--name-status', ref, '--', vaultRelToRepo], repoRoot);
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = parts[0] ?? '';
      const repoRelPath = (code.startsWith('R') ? parts[2] : parts[1]) ?? '';
      if (!repoRelPath.endsWith('.md')) continue;
      if (repoRelPath.includes('/.index/') || repoRelPath.startsWith('.index/')) continue;

      const absPath = path.join(repoRoot, repoRelPath);
      const vaultRel = path.relative(vaultAbs, absPath);
      seen.add(vaultRel);

      const status: VaultDiffEntry['status'] = code.startsWith('A')
        ? 'added'
        : code.startsWith('D')
          ? 'deleted'
          : code.startsWith('R')
            ? 'renamed'
            : 'modified';

      let raw = '';
      if (status === 'deleted') {
        try {
          raw = runGit(['show', `${ref}:${repoRelPath}`], repoRoot);
        } catch {
          raw = '';
        }
      } else if (fs.existsSync(absPath)) {
        raw = fs.readFileSync(absPath, 'utf8');
      }

      const meta = summarizeDoc(raw);
      entries.push({
        status,
        relPath: vaultRel,
        kind: meta.kind,
        entityId: meta.entityId,
        summary: meta.summary,
      });
    }
  }

  // 2. Untracked new markdown files inside the vault
  const untracked = runGit(
    ['ls-files', '--others', '--exclude-standard', '--', vaultRelToRepo],
    repoRoot,
  );
  for (const line of untracked.split(/\r?\n/)) {
    const repoRelPath = line.trim();
    if (!repoRelPath || !repoRelPath.endsWith('.md')) continue;
    const absPath = path.join(repoRoot, repoRelPath);
    const vaultRel = path.relative(vaultAbs, absPath);
    if (seen.has(vaultRel) || !fs.existsSync(absPath)) continue;
    const raw = fs.readFileSync(absPath, 'utf8');
    const meta = summarizeDoc(raw);
    entries.push({
      status: 'added',
      relPath: vaultRel,
      kind: meta.kind,
      entityId: meta.entityId,
      summary: meta.summary,
    });
  }

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const byKind: Record<string, number> = {};
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const e of entries) {
    if (e.status === 'added') added++;
    else if (e.status === 'deleted') deleted++;
    else modified++;
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  }

  return {
    vaultPath: vaultAbs,
    repoRoot,
    ref: hasRef ? ref : '(uncommitted)',
    entries,
    counts: { added, modified, deleted, byKind },
  };
}

export function formatVaultDiff(report: VaultDiffReport): string {
  const lines = [
    `evo-engram diff (${report.vaultPath} vs ${report.ref})`,
    `  Summary: +${report.counts.added} added, ~${report.counts.modified} modified, -${report.counts.deleted} deleted`,
  ];
  if (report.entries.length === 0) {
    lines.push('  No vault Markdown changes detected.');
    return `${lines.join('\n')}\n`;
  }
  for (const e of report.entries) {
    const sym = e.status === 'added' ? '+' : e.status === 'deleted' ? '-' : '~';
    lines.push(`  ${sym} [${e.kind}] ${e.entityId} (${e.relPath}) — ${e.summary}`);
  }
  return `${lines.join('\n')}\n`;
}
