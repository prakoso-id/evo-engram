import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_RULES_TARGETS, initAgentRules, renderAgentRulesBlock } from '../src/cli/init-rules.js';
import { ALL_SETUP_CLIENTS, detectInstalledClients, runSetupWizard } from '../src/cli/setup.js';
import { cleanupTempVault, createTempVault } from './helpers.js';

describe('v1.2.0: Universal 12-Agent Auto-Setup (--global), Proactive Auto-Save Rules & Hooks', () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string) => {
    const d = createTempVault(prefix);
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length > 0) cleanupTempVault(dirs.pop()!);
  });

  it('includes proactive auto-save and secret guardrails across all 8 universal rules targets', () => {
    const block = renderAgentRulesBlock('full');
    expect(block).toContain('Proactive Auto-Save');
    expect(block).toContain('NEVER store API keys, passwords, tokens');

    const projectDir = makeTmp('rules-all');
    const { updatedFiles } = initAgentRules({
      dir: projectDir,
      targets: [...ALL_RULES_TARGETS],
      mode: 'full',
    });
    expect(updatedFiles).toHaveLength(8);
    expect(fs.existsSync(path.join(projectDir, 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.cursorrules'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, 'GEMINI.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.windsurfrules'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.github', 'copilot-instructions.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.clinerules'))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, '.roorules'))).toBe(true);
  });

  it('detects and configures all 12 coding agents in --global mode with client-accurate schemas, backups, rules, and hooks', () => {
    const projectDir = makeTmp('univ-proj');
    const homeDir = makeTmp('univ-home');

    // Create markers for additional coding agents (windsurf, gemini-cli, codex, vscode, cline, roo, zed)
    fs.mkdirSync(path.join(homeDir, '.codeium', 'windsurf'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.codex', 'config.toml'), 'model = "gpt-5"\n');
    fs.mkdirSync(path.join(homeDir, '.config', 'zed'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(homeDir, '.config', 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(homeDir, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), '{}\n');

    const detected = detectInstalledClients(projectDir, homeDir, 'linux');
    expect(detected).toEqual(
      expect.arrayContaining(['windsurf', 'codex', 'zed', 'cline', 'roo', 'gemini-cli']),
    );

    const summary = runSetupWizard({
      clients: [...ALL_SETUP_CLIENTS],
      dir: projectDir,
      homeDir,
      platform: 'linux',
      global: true,
      commandBin: 'evo-engram',
      mode: 'full',
      withRules: true,
      withHooks: true,
    });

    expect(summary.global).toBe(true);
    expect(summary.actions).toHaveLength(12);

    const byClient = new Map(summary.actions.map((a) => [a.client, a]));
    const expectedVault = path.join(homeDir, '.evo-engram');

    // 1. Codex TOML preserves existing setting + appends [mcp_servers.evo-engram] + creates .bak
    const codexPath = byClient.get('codex')!.configPath;
    expect(byClient.get('codex')!.status).toBe('updated');
    expect(fs.existsSync(`${codexPath}.bak`)).toBe(true);
    const codexRaw = fs.readFileSync(codexPath, 'utf8');
    expect(codexRaw).toContain('model = "gpt-5"');
    expect(codexRaw).toContain('[mcp_servers.evo-engram]');
    expect(codexRaw).toContain('command = "evo-engram"');

    // 2. VS Code / Copilot uses `servers` with `type: "stdio"`
    const vscodeJson = JSON.parse(fs.readFileSync(byClient.get('vscode')!.configPath, 'utf8'));
    expect(vscodeJson.servers['evo-engram']).toEqual({
      type: 'stdio',
      command: 'evo-engram',
      args: ['--vault', expectedVault],
    });

    // 3. Zed uses `context_servers` with nested `command: { path, args, env }`
    const zedJson = JSON.parse(fs.readFileSync(byClient.get('zed')!.configPath, 'utf8'));
    expect(zedJson.context_servers['evo-engram']).toEqual({
      source: 'custom',
      command: {
        path: 'evo-engram',
        args: ['--vault', expectedVault],
        env: {},
      },
    });

    // 4. Windsurf, Gemini CLI, Cline, Roo, Claude Code, Antigravity use `mcpServers`
    for (const c of ['claude-code', 'cursor', 'antigravity', 'windsurf', 'gemini-cli', 'cline', 'roo'] as const) {
      const cfg = JSON.parse(fs.readFileSync(byClient.get(c)!.configPath, 'utf8'));
      expect(cfg.mcpServers['evo-engram']).toEqual({
        command: 'evo-engram',
        args: ['--vault', expectedVault],
      });
    }

    // 5. Global rules and global hooks were installed cleanly
    expect(fs.existsSync(path.join(homeDir, '.claude', 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.config', 'opencode', 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.gemini', 'config', 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.gemini', 'GEMINI.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.codex', 'AGENTS.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(homeDir, '.config', 'opencode', 'plugins', 'evo-engram-hook.js'))).toBe(true);

    // 6. Second global run is 100% idempotent (`unchanged`) including Codex TOML
    const second = runSetupWizard({
      clients: [...ALL_SETUP_CLIENTS],
      dir: projectDir,
      homeDir,
      platform: 'linux',
      global: true,
      commandBin: 'evo-engram',
      mode: 'full',
    });
    expect(second.actions.every((a) => a.status === 'unchanged')).toBe(true);
  });
});
