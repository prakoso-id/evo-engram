import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { cleanupTempVault, createTempVault } from './helpers.js';
import { createEvoEngramServer } from '../src/mcp/server.js';
import { resolveVaultPath } from '../src/index.js';

const vaults: string[] = [];
async function connectClient() {
  const dir = createTempVault();
  vaults.push(dir);
  const { server, close } = createEvoEngramServer(dir);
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

function parseToolJson(result: { content: unknown; isError?: boolean }): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  const arr = result.content as Array<{ type: string; text: string }>;
  expect(arr[0]?.type).toBe('text');
  return JSON.parse(arr[0]!.text) as Record<string, unknown>;
}

afterEach(() => {
  while (vaults.length > 0) cleanupTempVault(vaults.pop()!);
});

describe('Task 7: MCP Server (14 Tools, 3 Resources, 2 Prompts) & CLI', () => {
  it('test_registers_exact_14_tools_3_resources_2_prompts', async () => {
    const { client, cleanup } = await connectClient();

    const toolsRes = await client.listTools();
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual(
      [
        'conflict_manage',
        'memory_feedback',
        'memory_query',
        'memory_store',
        'sim_carry_over',
        'sim_get_context',
        'sim_init_run',
        'sim_merge_problems',
        'sim_record_outcome',
        'sim_record_prediction',
        'sim_report',
        'sim_transfer_json',
        'strategy_record',
        'vault_status',
      ].sort(),
    );

    const resourcesRes = await client.listResources();
    const templatesRes = await client.listResourceTemplates();
    const resourceUris = [
      ...resourcesRes.resources.map((r) => r.uri),
      ...templatesRes.resourceTemplates.map((t) => t.uriTemplate),
    ].sort();
    expect(resourceUris).toEqual([
      'engram://sim/evolution',
      'engram://sim/runs/{run_id}',
      'engram://vault/summary',
    ]);

    const promptsRes = await client.listPrompts();
    expect(promptsRes.prompts.map((p) => p.name).sort()).toEqual(['crsi-proposer', 'crsi-selector']);

    await cleanup();
  });

  it('test_all_tool_schemas_have_zero_json_schema_refs_and_typed_id_strings', async () => {
    const { client, cleanup } = await connectClient();
    const { tools } = await client.listTools();

    for (const tool of tools) {
      const serialized = JSON.stringify(tool.inputSchema);
      expect(serialized, `Tool ${tool.name} inputSchema must not contain $ref`).not.toContain('"$ref"');
      expect(tool.description && tool.description.length >= 60, `Tool ${tool.name} needs clear description`).toBe(true);
      expect(tool.annotations, `Tool ${tool.name} must define MCP ToolAnnotations`).toBeDefined();
      expect(tool.annotations?.openWorldHint).toBe(false);
      const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties;
      if (props) {
        for (const [propName, propDef] of Object.entries(props)) {
          expect(
            typeof propDef.description === 'string' && propDef.description.trim().length > 0,
            `Tool ${tool.name}.${propName} must have a non-empty description`,
          ).toBe(true);
        }
      }
    }

    const byName = new Map(tools.map((t) => [t.name, t.inputSchema as { properties?: Record<string, { type?: string }> }]));
    expect(byName.get('sim_carry_over')?.properties?.source_run_id?.type).toBe('string');
    expect(byName.get('sim_carry_over')?.properties?.target_run_id?.type).toBe('string');
    expect(byName.get('sim_merge_problems')?.properties?.source_problem_id?.type).toBe('string');
    expect(byName.get('sim_merge_problems')?.properties?.target_problem_id?.type).toBe('string');
    expect(byName.get('sim_record_outcome')?.properties?.problem_id?.type).toBe('string');
    expect(byName.get('sim_record_outcome')?.properties?.attempt_id?.type).toBe('string');
    expect(byName.get('sim_record_prediction')?.properties?.problem_id?.type).toBe('string');
    expect(byName.get('conflict_manage')?.properties?.memory_id_a?.type).toBe('string');
    expect(byName.get('conflict_manage')?.properties?.memory_id_b?.type).toBe('string');

    await cleanup();
  });

  it('test_end_to_end_cross_model_crsi_and_task_memory_flow', async () => {
    const { client, cleanup } = await connectClient();

    // 1. Task Memory flow
    const m1 = parseToolJson(
      await client.callTool({
        name: 'memory_store',
        arguments: {
          content: 'Use native node:sqlite for fast local FTS5 indexing',
          category: 'technical',
          importance: 0.9,
          role: 'coder',
          tags: ['sqlite', 'node'],
        },
      }),
    );
    const m2 = parseToolJson(
      await client.callTool({
        name: 'memory_store',
        arguments: {
          content: 'Keep PostgreSQL optional for large multi-tenant enterprise clusters',
          category: 'technical',
          importance: 0.8,
          role: 'coder',
          tags: ['postgres'],
        },
      }),
    );
    expect(m1.stored).toBe(true);
    expect(m2.stored).toBe(true);

    const qRes = parseToolJson(
      await client.callTool({
        name: 'memory_query',
        arguments: { query: 'node:sqlite indexing', agent_role: 'coder' },
      }),
    );
    expect((qRes.memories as unknown[]).length).toBeGreaterThanOrEqual(1);

    const fbRes = parseToolJson(
      await client.callTool({
        name: 'memory_feedback',
        arguments: { items: [{ memory_id: String(m1.id), helpful: true }] },
      }),
    );
    expect(fbRes.updated).toEqual([m1.id]);

    const stratRes = parseToolJson(
      await client.callTool({
        name: 'strategy_record',
        arguments: {
          pattern: 'Always verify tests fail before writing implementation code',
          evidence: 'Prevents false-positive tests',
          domain: 'coding',
        },
      }),
    );
    expect(stratRes.effectiveness).toBe(0.5);

    const confRes = parseToolJson(
      await client.callTool({
        name: 'conflict_manage',
        arguments: {
          action: 'create',
          topic: 'Local SQLite vs Postgres',
          memory_id_a: String(m1.id),
          memory_id_b: String(m2.id),
          stance_a: 'SQLite local-first',
          stance_b: 'Postgres enterprise',
        },
      }),
    );
    expect(confRes.status).toBe('open');

    // 2. SIM cross-model CRSI flow (Claude -> Gemini)
    parseToolJson(
      await client.callTool({
        name: 'sim_init_run',
        arguments: {
          run_id: 'run_claude',
          domain: 'coding',
          benchmark: 'tb2.1',
          policy_model: 'claude-opus-4',
        },
      }),
    );

    const pred = parseToolJson(
      await client.callTool({
        name: 'sim_record_prediction',
        arguments: {
          run_id: 'run_claude',
          round: 1,
          root_cause: 'Premature completion before verifier passes',
          what: 'Add completion gate',
          files: ['src/gate.ts'],
          predicted: ['t1', 't2'],
        },
      }),
    );

    const out = parseToolJson(
      await client.callTool({
        name: 'sim_record_outcome',
        arguments: {
          run_id: 'run_claude',
          problem_id: String(pred.problem_id),
          attempt_id: String(pred.attempt_id),
          fixed: ['t1'],
          missed: ['t2'],
          passed: 18,
          total: 33,
          accepted: true,
        },
      }),
    );
    expect(out.prediction_precision).toBeCloseTo(0.5, 5);

    parseToolJson(
      await client.callTool({
        name: 'sim_carry_over',
        arguments: {
          source_run_id: 'run_claude',
          target_run_id: 'run_gemini',
          domain: 'coding',
          benchmark: 'tb4',
          policy_model: 'gemini-2.5-pro',
        },
      }),
    );

    const ctx = parseToolJson(
      await client.callTool({
        name: 'sim_get_context',
        arguments: { run_id: 'run_gemini', mode: 'full' },
      }),
    );
    expect(String(ctx.context)).toContain('Premature completion before verifier passes');

    const report = parseToolJson(
      await client.callTool({
        name: 'sim_report',
        arguments: {},
      }),
    );
    expect(String(report.markdown)).toContain('flowchart LR');

    const status = parseToolJson(
      await client.callTool({
        name: 'vault_status',
        arguments: {},
      }),
    );
    expect((status.counts as Record<string, number>).sim_runs).toBe(2);

    // 3. Resources
    const summaryRes = await client.readResource({ uri: 'engram://vault/summary' });
    expect(JSON.parse(summaryRes.contents[0]!.text as string).counts.memories).toBe(2);

    const runRes = await client.readResource({ uri: 'engram://sim/runs/run_gemini' });
    expect(JSON.parse(runRes.contents[0]!.text as string).problems).toHaveLength(1);

    const evoRes = await client.readResource({ uri: 'engram://sim/evolution' });
    expect(evoRes.contents[0]!.text as string).toContain('Cross-Model Scorecard');

    // 4. Prompts
    const proposer = await client.getPrompt({ name: 'crsi-proposer', arguments: { run_id: 'run_gemini' } });
    expect((proposer.messages[0]!.content as { text: string }).text).toContain('sim_record_prediction');

    const selector = await client.getPrompt({ name: 'crsi-selector', arguments: { run_id: 'run_gemini' } });
    expect((selector.messages[0]!.content as { text: string }).text).toContain('sim_record_outcome');

    await cleanup();
  });

  it('test_vault_path_resolution_priority', () => {
    const cwd = '/tmp/project';
    expect(
      resolveVaultPath(['node', 'evo-engram', '--vault', '/custom/cli'], { EVO_ENGRAM_VAULT: '/custom/env' }, cwd),
    ).toBe(path.resolve('/custom/cli'));
    expect(
      resolveVaultPath(['node', 'evo-engram', '--vault=/custom/eq'], { EVO_ENGRAM_VAULT: '/custom/env' }, cwd),
    ).toBe(path.resolve('/custom/eq'));
    expect(
      resolveVaultPath(['node', 'evo-engram'], { EVO_ENGRAM_VAULT: '/custom/env' }, cwd),
    ).toBe(path.resolve('/custom/env'));
    expect(
      resolveVaultPath(['node', 'evo-engram'], {}, cwd),
    ).toBe(path.resolve(cwd, '.evo-engram'));
  });
});
