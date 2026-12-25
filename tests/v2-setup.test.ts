import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { detectInstalledClients, runSetupWizard } from '../src/cli/setup.js';
import { createTempVault, cleanupTempVault } from './helpers.js';

describe('Task 1: Auto-Setup Wizard (`evo-engram setup`)', () => {
  const tempDirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    while (tempDirs.length > 0) cleanupTempVault(tempDirs.pop()!);
  });

  it('auto-detects installed clients from project & home markers', () => {
    const projectDir = makeTmp('setup-proj');
    const homeDir = makeTmp('setup-home');

    fs.mkdirSync(path.join(projectDir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'CLAUDE.md'), '# claude\n');
    fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'antigravity'), { recursive: true });

    const detected = detectInstalledClients(projectDir, homeDir, 'linux');
    expect(detected).toContain('claude-code');
    expect(detected).toContain('cursor');
    expect(detected).toContain('opencode');
    expect(detected).toContain('antigravity');
    expect(detected).not.toContain('claude-desktop');
  });

  it('writes valid client-specific configs, creates .bak backups, and is idempotent', () => {
    const projectDir = makeTmp('setup-write');
    const homeDir = makeTmp('setup-home2');

    // Seed existing .mcp.json with another MCP server to verify non-destructive merge
    const existingMcp = path.join(projectDir, '.mcp.json');
    fs.writeFileSync(
      existingMcp,
      JSON.stringify({ mcpServers: { other: { command: 'node', args: ['other.js'] } } }, null, 2),
    );

    const first = runSetupWizard({
      clients: ['claude-code', 'cursor', 'opencode', 'claude-desktop', 'antigravity'],
      dir: projectDir,
      homeDir,
      platform: 'linux',
      vaultPath: './.engram',
      globalVaultPath: '~/.evo-engram',
      mode: 'full',
      withRules: true,
    });

    const byClient = new Map(first.actions.map((a) => [a.client, a]));
    expect(byClient.get('claude-code')?.status).toBe('updated');
    expect(byClient.get('claude-code')?.backupPath).toBe(`${existingMcp}.bak`);
    expect(fs.existsSync(`${existingMcp}.bak`)).toBe(true);

    // Non-destructive merge kept existing server
    const mcpJson = JSON.parse(fs.readFileSync(existingMcp, 'utf8'));
    expect(mcpJson.mcpServers.other).toBeDefined();
    expect(mcpJson.mcpServers['evo-engram']).toEqual({
      command: 'npx',
      args: ['-y', 'evo-engram', '--vault', './.engram', '--global-vault', '~/.evo-engram'],
    });

    // OpenCode uses `mcp` with `type: local` and command array
    const opencodeJson = JSON.parse(fs.readFileSync(path.join(projectDir, 'opencode.json'), 'utf8'));
    expect(opencodeJson.mcp['evo-engram']).toEqual({
      type: 'local',
      command: ['npx', '-y', 'evo-engram', '--vault', './.engram', '--global-vault', '~/.evo-engram'],
      enabled: true,
    });

    // Claude Desktop automatically defaults to `--mode general` when mode=full
    const desktopPath = byClient.get('claude-desktop')!.configPath;
    const desktopJson = JSON.parse(fs.readFileSync(desktopPath, 'utf8'));
    expect(desktopJson.mcpServers['evo-engram'].args).toContain('--mode');
    expect(desktopJson.mcpServers['evo-engram'].args).toContain('general');

    // Rules were written
    expect(first.rulesUpdated.length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(projectDir, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.cursorrules'))).toBe(true);

    // Second run is idempotent (`unchanged`)
    const second = runSetupWizard({
      clients: ['claude-code', 'opencode'],
      dir: projectDir,
      homeDir,
      platform: 'linux',
      vaultPath: './.engram',
      globalVaultPath: '~/.evo-engram',
      mode: 'full',
    });
    expect(second.actions.every((a) => a.status === 'unchanged')).toBe(true);
  });

  it('supports --dry-run without creating files and runs via built CLI', () => {
    const projectDir = makeTmp('setup-dry');
    const summary = runSetupWizard({
      clients: ['claude-code', 'cursor'],
      dir: projectDir,
      mode: 'full',
      dryRun: true,
      withRules: true,
    });
    expect(summary.actions.every((a) => a.status === 'planned')).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.mcp.json'))).toBe(false);
    expect(summary.rulesUpdated).toEqual([]);
  });

  it('executes `setup --client cursor --dry-run --json` via CLI entrypoint', () => {
    const projectDir = makeTmp('setup-cli');
    const out = execFileSync(
      process.execPath,
      [
        path.resolve('dist/index.js'),
        'setup',
        '--client',
        'cursor',
        '--dir',
        projectDir,
        '--dry-run',
        '--json',
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    expect(parsed.actions).toHaveLength(1);
    expect(parsed.actions[0].client).toBe('cursor');
    expect(parsed.actions[0].status).toBe('planned');
  });
});
