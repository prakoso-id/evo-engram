import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerMode } from '../types.js';
import { atomicWriteFile } from '../vault/markdown.js';
import { initAgentHooks, type HookTarget } from './hooks.js';
import { initAgentRules, patchRulesFile, type RulesTarget } from './init-rules.js';

export type SetupClient =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'opencode'
  | 'antigravity'
  | 'windsurf'
  | 'gemini-cli'
  | 'codex'
  | 'vscode'
  | 'cline'
  | 'roo'
  | 'zed';

export const ALL_SETUP_CLIENTS: readonly SetupClient[] = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'opencode',
  'antigravity',
  'windsurf',
  'gemini-cli',
  'codex',
  'vscode',
  'cline',
  'roo',
  'zed',
];

export interface SetupOptions {
  clients: SetupClient[] | 'auto';
  dir: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  vaultPath?: string;
  globalVaultPath?: string;
  global?: boolean;
  commandBin?: string;
  mode: ServerMode;
  withRules?: boolean;
  withHooks?: boolean;
  dryRun?: boolean;
}

export interface SetupActionResult {
  client: SetupClient;
  configPath: string;
  status: 'created' | 'updated' | 'unchanged' | 'planned';
  backupPath?: string;
}

export interface SetupSummary {
  detectedClients: SetupClient[];
  global: boolean;
  actions: SetupActionResult[];
  rulesUpdated: string[];
  hooksUpdated: string[];
}

function getVsCodeUserDir(homeDir: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Code', 'User');
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User');
  }
  return path.join(homeDir, '.config', 'Code', 'User');
}

export function getClientConfigPath(
  client: SetupClient,
  dir: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  globalScope = false,
): string {
  const vsCodeUser = getVsCodeUserDir(homeDir, platform);
  switch (client) {
    case 'claude-code':
      return globalScope ? path.join(homeDir, '.claude.json') : path.join(dir, '.mcp.json');
    case 'cursor':
      return globalScope
        ? path.join(homeDir, '.cursor', 'mcp.json')
        : path.join(dir, '.cursor', 'mcp.json');
    case 'opencode':
      return globalScope
        ? path.join(homeDir, '.config', 'opencode', 'opencode.json')
        : path.join(dir, 'opencode.json');
    case 'antigravity': {
      const agyConfigDir = path.join(homeDir, '.gemini', 'config');
      if (globalScope || fs.existsSync(agyConfigDir)) {
        return path.join(agyConfigDir, 'mcp_config.json');
      }
      return path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
    }
    case 'windsurf':
      return path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json');
    case 'gemini-cli':
      return globalScope
        ? path.join(homeDir, '.gemini', 'settings.json')
        : path.join(dir, '.gemini', 'settings.json');
    case 'codex':
      return path.join(homeDir, '.codex', 'config.toml');
    case 'vscode':
      return globalScope
        ? path.join(vsCodeUser, 'mcp.json')
        : path.join(dir, '.vscode', 'mcp.json');
    case 'cline':
      return path.join(
        vsCodeUser,
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json',
      );
    case 'roo':
      return path.join(
        vsCodeUser,
        'globalStorage',
        'rooveterinaryinc.roo-cline',
        'settings',
        'mcp_settings.json',
      );
    case 'zed':
      return path.join(homeDir, '.config', 'zed', 'settings.json');
    case 'claude-desktop': {
      if (platform === 'darwin') {
        return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'win32') {
        const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
        return path.join(appData, 'Claude', 'claude_desktop_config.json');
      }
      return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
    }
  }
}

export function detectInstalledClients(
  dir: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): SetupClient[] {
  const detected: SetupClient[] = [];
  const vsCodeUser = getVsCodeUserDir(homeDir, platform);

  if (
    fs.existsSync(path.join(dir, '.mcp.json')) ||
    fs.existsSync(path.join(dir, 'CLAUDE.md')) ||
    fs.existsSync(path.join(homeDir, '.claude')) ||
    fs.existsSync(path.join(homeDir, '.claude.json'))
  ) {
    detected.push('claude-code');
  }

  const claudeDesktopPath = getClientConfigPath('claude-desktop', dir, homeDir, platform, true);
  if (fs.existsSync(path.dirname(claudeDesktopPath))) {
    detected.push('claude-desktop');
  }

  if (
    fs.existsSync(path.join(dir, '.cursor')) ||
    fs.existsSync(path.join(dir, '.cursorrules')) ||
    fs.existsSync(path.join(homeDir, '.cursor'))
  ) {
    detected.push('cursor');
  }

  if (
    fs.existsSync(path.join(dir, 'opencode.json')) ||
    fs.existsSync(path.join(homeDir, '.config', 'opencode'))
  ) {
    detected.push('opencode');
  }

  if (
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'config', 'mcp_config.json'))
  ) {
    detected.push('antigravity');
  }

  if (
    fs.existsSync(path.join(homeDir, '.codeium', 'windsurf')) ||
    fs.existsSync(path.join(dir, '.windsurfrules'))
  ) {
    detected.push('windsurf');
  }

  if (
    fs.existsSync(path.join(dir, '.gemini', 'settings.json')) ||
    fs.existsSync(path.join(dir, 'GEMINI.md')) ||
    fs.existsSync(path.join(homeDir, '.gemini', 'settings.json'))
  ) {
    detected.push('gemini-cli');
  }

  if (fs.existsSync(path.join(homeDir, '.codex'))) {
    detected.push('codex');
  }

  if (
    fs.existsSync(path.join(dir, '.vscode')) ||
    fs.existsSync(path.join(vsCodeUser, 'mcp.json'))
  ) {
    detected.push('vscode');
  }

  if (
    fs.existsSync(path.join(vsCodeUser, 'globalStorage', 'saoudrizwan.claude-dev')) ||
    fs.existsSync(path.join(dir, '.clinerules'))
  ) {
    detected.push('cline');
  }

  if (
    fs.existsSync(path.join(vsCodeUser, 'globalStorage', 'rooveterinaryinc.roo-cline')) ||
    fs.existsSync(path.join(dir, '.roorules'))
  ) {
    detected.push('roo');
  }

  if (fs.existsSync(path.join(homeDir, '.config', 'zed'))) {
    detected.push('zed');
  }

  return detected;
}

function buildServerCommand(options: {
  vaultPath?: string;
  globalVaultPath?: string;
  mode: ServerMode;
  client: SetupClient;
  commandBin?: string;
}): { command: string; args: string[] } {
  const command = options.commandBin || 'npx';
  const args = options.commandBin ? [] : ['-y', 'evo-engram'];
  if (options.vaultPath) {
    args.push('--vault', options.vaultPath);
  }
  if (options.globalVaultPath) {
    args.push('--global-vault', options.globalVaultPath);
  }
  const effectiveMode =
    options.client === 'claude-desktop' && options.mode === 'full' ? 'general' : options.mode;
  if (effectiveMode !== 'full') {
    args.push('--mode', effectiveMode);
  }
  return { command, args };
}

function buildJsonClientEntry(
  client: SetupClient,
  options: { vaultPath?: string; globalVaultPath?: string; mode: ServerMode; commandBin?: string },
): { rootKey: 'mcpServers' | 'mcp' | 'servers' | 'context_servers'; entry: Record<string, unknown> } {
  const { command, args } = buildServerCommand({ ...options, client });

  if (client === 'opencode') {
    return {
      rootKey: 'mcp',
      entry: {
        type: 'local',
        command: [command, ...args],
        enabled: true,
      },
    };
  }

  if (client === 'vscode') {
    return {
      rootKey: 'servers',
      entry: {
        type: 'stdio',
        command,
        args,
      },
    };
  }

  if (client === 'zed') {
    return {
      rootKey: 'context_servers',
      entry: {
        source: 'custom',
        command: {
          path: command,
          args,
          env: {},
        },
      },
    };
  }

  return {
    rootKey: 'mcpServers',
    entry: {
      command,
      args,
    },
  };
}

const CODEX_TOML_START = '# evo-engram:start';
const CODEX_TOML_END = '# evo-engram:end';

function renderCodexTomlBlock(command: string, args: string[]): string {
  const q = (s: string) => JSON.stringify(s);
  return [
    CODEX_TOML_START,
    '[mcp_servers.evo-engram]',
    `command = ${q(command)}`,
    `args = [${args.map(q).join(', ')}]`,
    CODEX_TOML_END,
  ].join('\n');
}

function patchCodexToml(existing: string, block: string): string {
  const startIdx = existing.indexOf(CODEX_TOML_START);
  const endIdx =
    startIdx !== -1 ? existing.indexOf(CODEX_TOML_END, startIdx + CODEX_TOML_START.length) : -1;

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + CODEX_TOML_END.length).trimStart();
    const parts = [before, block, after].filter((p) => p.length > 0);
    return `${parts.join('\n\n')}\n`;
  }

  const trimmed = existing.trimEnd();
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

export function runSetupWizard(options: SetupOptions): SetupSummary {
  const dir = path.resolve(options.dir);
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const globalScope = options.global ?? false;
  const effectiveVault =
    options.vaultPath ?? (globalScope ? path.join(homeDir, '.evo-engram') : undefined);
  const detectedClients = detectInstalledClients(dir, homeDir, platform);

  const targetClients: SetupClient[] =
    options.clients === 'auto'
      ? detectedClients.length > 0
        ? detectedClients
        : ['claude-code']
      : Array.from(new Set(options.clients));

  const actions: SetupActionResult[] = [];

  for (const client of targetClients) {
    const configPath = getClientConfigPath(client, dir, homeDir, platform, globalScope);
    const existed = fs.existsSync(configPath);

    if (client === 'codex') {
      const { command, args } = buildServerCommand({
        vaultPath: effectiveVault,
        globalVaultPath: options.globalVaultPath,
        mode: options.mode,
        client,
        commandBin: options.commandBin,
      });
      const existingRaw = existed ? fs.readFileSync(configPath, 'utf8') : '';
      const nextRaw = patchCodexToml(existingRaw, renderCodexTomlBlock(command, args));
      if (existed && existingRaw === nextRaw) {
        actions.push({ client, configPath, status: 'unchanged' });
        continue;
      }
      if (options.dryRun) {
        actions.push({ client, configPath, status: 'planned' });
        continue;
      }
      let backupPath: string | undefined;
      if (existed) {
        backupPath = `${configPath}.bak`;
        fs.copyFileSync(configPath, backupPath);
      }
      atomicWriteFile(configPath, nextRaw);
      actions.push({
        client,
        configPath,
        status: existed ? 'updated' : 'created',
        backupPath,
      });
      continue;
    }

    const current = readJsonObjectSafe(configPath);
    const { rootKey, entry } = buildJsonClientEntry(client, {
      vaultPath: effectiveVault,
      globalVaultPath: options.globalVaultPath,
      mode: options.mode,
      commandBin: options.commandBin,
    });

    const sectionRaw = current[rootKey];
    const section =
      sectionRaw && typeof sectionRaw === 'object' && !Array.isArray(sectionRaw)
        ? { ...(sectionRaw as Record<string, unknown>) }
        : {};

    const prevSerialized = JSON.stringify(section['evo-engram']);
    const nextSerialized = JSON.stringify(entry);
    if (existed && prevSerialized === nextSerialized) {
      actions.push({ client, configPath, status: 'unchanged' });
      continue;
    }

    if (options.dryRun) {
      actions.push({ client, configPath, status: 'planned' });
      continue;
    }

    let backupPath: string | undefined;
    if (existed) {
      backupPath = `${configPath}.bak`;
      fs.copyFileSync(configPath, backupPath);
    }

    section['evo-engram'] = entry;
    const nextRoot: Record<string, unknown> = {
      ...current,
      [rootKey]: section,
    };

    if (client === 'opencode' && !nextRoot.$schema) {
      nextRoot.$schema = 'https://opencode.ai/config.json';
    }

    atomicWriteFile(configPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
    actions.push({
      client,
      configPath,
      status: existed ? 'updated' : 'created',
      backupPath,
    });
  }

  let rulesUpdated: string[] = [];
  if (options.withRules && !options.dryRun) {
    if (globalScope) {
      const globalRuleFiles = new Set<string>();
      if (targetClients.includes('claude-code')) {
        globalRuleFiles.add(path.join(homeDir, '.claude', 'CLAUDE.md'));
      }
      if (targetClients.includes('opencode')) {
        globalRuleFiles.add(path.join(homeDir, '.config', 'opencode', 'AGENTS.md'));
      }
      if (targetClients.includes('antigravity')) {
        globalRuleFiles.add(path.join(homeDir, '.gemini', 'config', 'AGENTS.md'));
      }
      if (targetClients.includes('gemini-cli')) {
        globalRuleFiles.add(path.join(homeDir, '.gemini', 'GEMINI.md'));
      }
      if (targetClients.includes('codex')) {
        globalRuleFiles.add(path.join(homeDir, '.codex', 'AGENTS.md'));
      }
      if (targetClients.includes('windsurf')) {
        globalRuleFiles.add(path.join(homeDir, '.codeium', 'windsurf', 'memories', 'global_rules.md'));
      }
      rulesUpdated = Array.from(globalRuleFiles).map((f) => patchRulesFile(f, options.mode));
    } else {
      const ruleTargets = new Set<RulesTarget>(['agents']);
      if (targetClients.includes('claude-code')) ruleTargets.add('claude');
      if (targetClients.includes('cursor')) ruleTargets.add('cursor');
      if (targetClients.includes('gemini-cli')) ruleTargets.add('gemini');
      if (targetClients.includes('windsurf')) ruleTargets.add('windsurf');
      if (targetClients.includes('vscode')) ruleTargets.add('copilot');
      if (targetClients.includes('cline')) ruleTargets.add('cline');
      if (targetClients.includes('roo')) ruleTargets.add('roo');
      rulesUpdated = initAgentRules({
        dir,
        targets: Array.from(ruleTargets),
        mode: options.mode,
      }).updatedFiles;
    }
  }

  let hooksUpdated: string[] = [];
  if (options.withHooks && !options.dryRun) {
    const hookTargets = new Set<HookTarget>();
    if (targetClients.includes('claude-code')) hookTargets.add('claude');
    if (targetClients.includes('cursor') && !globalScope) hookTargets.add('cursor');
    if (targetClients.includes('opencode')) hookTargets.add('opencode');
    if (hookTargets.size === 0) hookTargets.add('claude');
    hooksUpdated = initAgentHooks({
      dir,
      targets: Array.from(hookTargets),
      vaultPath: effectiveVault,
      global: globalScope,
      homeDir,
      commandBin: options.commandBin,
    }).updatedFiles;
  }

  return { detectedClients, global: globalScope, actions, rulesUpdated, hooksUpdated };
}
