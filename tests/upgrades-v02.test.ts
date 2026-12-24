import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { VaultSync } from '../src/vault/sync.js';
import { StrategyService } from '../src/memory/strategy-service.js';
import { ConflictService } from '../src/memory/conflict-service.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { createEvoEngramServer } from '../src/mcp/server.js';
import { resolveServerMode } from '../src/index.js';
import { initAgentRules } from '../src/cli/init-rules.js';

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = createTempVault();
  tempDirs.push(dir);
  return dir;
}

async function connectClient(mode?: 'full' | 'general') {
  const dir = makeTempDir();
  const { server, close } = createEvoEngramServer(dir, mode ? { mode } : undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    dir,
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
      close();
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) cleanupTempVault(tempDirs.pop()!);
});

describe('Upgrade 1: Zero-Cost Semantic Recall (Porter Stemming + Aliases + 1-Hop Graph)', () => {
  it('test_fts5_porter_stemming_matches_morphological_variants', async () => {
    const dir = makeTempDir();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    await memories.store({
      content: 'Always authenticate requests using signed cookies before mutating state',
      category: 'technical',
      importance: 0.9,
      tags: ['security'],
    });

    const res = await memories.query({ query: 'authenticating mutated' });
    expect(res.memories.length).toBeGreaterThanOrEqual(1);
    expect(res.memories[0]!.content).toContain('authenticate');
    sync.close();
  });

  it('test_aliases_bridge_synonym_gap_login_to_oauth_pkce', async () => {
    const dir = makeTempDir();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    const stored = await memories.store({
      content: 'Mobile clients must use OAuth 2.0 PKCE with rotating refresh tokens',
      category: 'technical',
      importance: 0.9,
      tags: ['oauth', 'mobile'],
      aliases: ['login', 'sign-in', 'authentication', 'session'],
    });
    expect(stored.stored).toBe(true);

    // Query uses zero words from content ("login") — matched via aliases!
    const res = await memories.query({ query: 'login' });
    expect(res.memories).toHaveLength(1);
    expect(res.memories[0]!.id).toBe(stored.id);
    expect(res.memories[0]!.aliases).toContain('login');
    sync.close();
  });

  it('test_one_hop_related_ids_graph_surfaces_linked_memory', async () => {
    const dir = makeTempDir();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    // Unrelated decoy so fallback scan isn't triggered
    await memories.store({
      content: 'Use Prettier with 2-space indentation for TypeScript formatting',
      category: 'preferences',
      importance: 0.7,
      tags: ['formatting'],
    });

    // Target memory has no mention of "login"
    const pkce = await memories.store({
      content: 'Rotate PKCE code_verifier per authorization grant and expire after 60s',
      category: 'technical',
      importance: 0.9,
      tags: ['pkce'],
    });

    // Entry memory mentions "login" and links to pkce via related_ids
    const loginEntry = await memories.store({
      content: 'Web and mobile login entrypoints share the unified session gateway',
      category: 'technical',
      importance: 0.85,
      tags: ['gateway'],
      related_ids: [pkce.id!],
    });

    const res = await memories.query({ query: 'login' });
    const ids = res.memories.map((m) => m.id);
    expect(ids).toContain(loginEntry.id);
    expect(ids).toContain(pkce.id);
    // Direct hit ranks ahead of 1-hop neighbor
    expect(ids.indexOf(loginEntry.id!)).toBeLessThan(ids.indexOf(pkce.id!));
    sync.close();
  });

  it('test_reverse_one_hop_link_also_surfaces_pointing_memory', async () => {
    const dir = makeTempDir();
    const sync = new VaultSync(dir);
    const memories = new MemoryService(sync, new StrategyService(sync), new ConflictService(sync));

    const hub = await memories.store({
      content: 'Checkout payment gateway uses idempotency keys',
      category: 'technical',
      importance: 0.85,
      tags: ['payments'],
    });

    // Child points back to hub, without containing the word "checkout"
    const child = await memories.store({
      content: 'Retry HTTP 503 with exponential backoff capped at 30 seconds',
      category: 'technical',
      importance: 0.85,
      tags: ['resilience'],
      related_ids: [hub.id!],
    });

    const res = await memories.query({ query: 'checkout' });
    const ids = res.memories.map((m) => m.id);
    expect(ids).toContain(hub.id);
    expect(ids).toContain(child.id);
    sync.close();
  });
});

describe('Upgrade 2: Agent Discipline CLI (init-rules)', () => {
  it('test_init_rules_creates_and_idempotently_updates_agents_md_and_claude_md', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Project Rules\n\nExisting team notes.\n', 'utf8');

    const first = initAgentRules({ dir, targets: ['agents', 'claude', 'cursor'], mode: 'full' });
    expect(first.updatedFiles).toHaveLength(3);

    const agentsContent = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(agentsContent).toContain('Existing team notes.');
    expect(agentsContent).toContain('sim_record_prediction');
    expect(agentsContent).toContain('<!-- evo-engram:rules-start -->');

    // Re-running with general mode replaces the marked block cleanly without duplicating
    const second = initAgentRules({ dir, targets: ['agents'], mode: 'general' });
    expect(second.updatedFiles).toHaveLength(1);
    const updatedAgents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    expect(updatedAgents).toContain('Existing team notes.');
    expect(updatedAgents).toContain('memory_query');
    expect(updatedAgents).not.toContain('sim_record_prediction');
    expect(updatedAgents.match(/<!-- evo-engram:rules-start -->/g)).toHaveLength(1);
  });
});

describe('Upgrade 4: Server Mode (--mode general | full)', () => {
  it('test_general_mode_exposes_only_6_cognitive_tools_1_resource_0_prompts', async () => {
    const { client, cleanup } = await connectClient('general');

    const toolsRes = await client.listTools();
    expect(toolsRes.tools.map((t) => t.name).sort()).toEqual([
      'conflict_manage',
      'memory_feedback',
      'memory_query',
      'memory_store',
      'strategy_record',
      'vault_status',
    ]);

    const resourcesRes = await client.listResources();
    const templatesRes = await client.listResourceTemplates();
    expect(resourcesRes.resources.map((r) => r.uri)).toEqual(['engram://vault/summary']);
    expect(templatesRes.resourceTemplates).toEqual([]);

    // No SIM prompts capability advertised in general mode
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();

    // vault_status reports active mode
    const statusRaw = await client.callTool({ name: 'vault_status', arguments: {} });
    const statusJson = JSON.parse((statusRaw.content as Array<{ text: string }>)[0]!.text) as { mode: string };
    expect(statusJson.mode).toBe('general');

    // Ensure schemas still have zero $ref
    for (const tool of toolsRes.tools) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"$ref"');
    }

    await cleanup();
  });

  it('test_resolve_server_mode_cli_and_env_priority', () => {
    expect(resolveServerMode(['node', 'evo-engram', '--mode', 'general'], { EVO_ENGRAM_MODE: 'full' })).toBe('general');
    expect(resolveServerMode(['node', 'evo-engram', '--mode=general'], {})).toBe('general');
    expect(resolveServerMode(['node', 'evo-engram'], { EVO_ENGRAM_MODE: 'general' })).toBe('general');
    expect(resolveServerMode(['node', 'evo-engram'], {})).toBe('full');
    expect(() => resolveServerMode(['node', 'evo-engram', '--mode', 'invalid'], {})).toThrow(/Invalid mode/i);
  });
});
