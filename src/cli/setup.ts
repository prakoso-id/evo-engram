import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerMode } from '../types.js';
import { atomicWriteFile } from '../vault/markdown.js';
import { initAgentHooks, type HookTarget } from './hooks.js';
import { initAgentRules, type RulesTarget } from './init-rules.js';

export type SetupClient =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'opencode'
  | 'antigravity';

export const ALL_SETUP_CLIENTS: readonly SetupClient[] = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'opencode',
  'antigravity',
];

export interface SetupOptions {
  clients: SetupClient[] | 'auto';
  dir: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  vaultPath?: string;
  globalVaultPath?: string;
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
  actions: SetupActionResult[];
  rulesUpdated: string[];
  hooksUpdated: string[];
}

export function getClientConfigPath(
  client: SetupClient,
  dir: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  switch (client) {
    case 'claude-code':
      return path.join(dir, '.mcp.json');
    case 'cursor':
      return path.join(dir, '.cursor', 'mcp.json');
    case 'opencode':
      return path.join(dir, 'opencode.json');
    case 'antigravity':
      return path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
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

  // Project-level or home-level markers
  if (
    fs.existsSync(path.join(dir, '.mcp.json')) ||
    fs.existsSync(path.join(dir, 'CLAUDE.md')) ||
    fs.existsSync(path.join(homeDir, '.claude'))
  ) {
    detected.push('claude-code');
  }

  const claudeDesktopPath = getClientConfigPath('claude-desktop', dir, homeDir, platform);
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
    fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli'))
  ) {
    detected.push('antigravity');
  }

  return detected;
}

function buildEvoEngramArgs(options: {
  vaultPath?: string;
  globalVaultPath?: string;
  mode: ServerMode;
  client: SetupClient;
}): string[] {
  const args = ['-y', 'evo-engram'];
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
  return args;
}

function buildClientEntry(
  client: SetupClient,
  options: { vaultPath?: string; globalVaultPath?: string; mode: ServerMode },
): { rootKey: 'mcpServers' | 'mcp'; entry: Record<string, unknown> } {
  const args = buildEvoEngramArgs({ ...options, client });
  if (client === 'opencode') {
    return {
      rootKey: 'mcp',
      entry: {
        type: 'local',
        command: ['npx', ...args],
        enabled: true,
      },
    };
  }
  return {
    rootKey: 'mcpServers',
    entry: {
      command: 'npx',
      args,
    },
  };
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
  const detectedClients = detectInstalledClients(dir, homeDir, platform);

  const targetClients: SetupClient[] =
    options.clients === 'auto'
      ? detectedClients.length > 0
        ? detectedClients
        : ['claude-code']
      : Array.from(new Set(options.clients));

  const actions: SetupActionResult[] = [];

  for (const client of targetClients) {
    const configPath = getClientConfigPath(client, dir, homeDir, platform);
    const existed = fs.existsSync(configPath);
    const current = readJsonObjectSafe(configPath);
    const { rootKey, entry } = buildClientEntry(client, {
      vaultPath: options.vaultPath,
      globalVaultPath: options.globalVaultPath,
      mode: options.mode,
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
    const ruleTargets = new Set<RulesTarget>(['agents']);
    if (targetClients.includes('claude-code')) ruleTargets.add('claude');
    if (targetClients.includes('cursor')) ruleTargets.add('cursor');
    rulesUpdated = initAgentRules({
      dir,
      targets: Array.from(ruleTargets),
      mode: options.mode,
    }).updatedFiles;
  }

  let hooksUpdated: string[] = [];
  if (options.withHooks && !options.dryRun) {
    const hookTargets = new Set<HookTarget>();
    if (targetClients.includes('claude-code')) hookTargets.add('claude');
    if (targetClients.includes('cursor')) hookTargets.add('cursor');
    if (targetClients.includes('opencode')) hookTargets.add('opencode');
    if (hookTargets.size === 0) hookTargets.add('claude');
    hooksUpdated = initAgentHooks({
      dir,
      targets: Array.from(hookTargets),
      vaultPath: options.vaultPath,
    }).updatedFiles;
  }

  return { detectedClients, actions, rulesUpdated, hooksUpdated };
}
