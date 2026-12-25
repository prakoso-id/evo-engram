import http from 'node:http';
import { SimService } from '../sim/sim-service.js';
import { renderEvolutionReport } from '../sim/sim-report.js';
import { LayeredVaultHub } from '../vault/layered.js';

export interface InspectSnapshot {
  vault_path: string;
  global_vault_path: string | null;
  generated_at: string;
  counts: {
    memories: number;
    archived_memories: number;
    strategies: number;
    conflicts: number;
    active_conflicts: number;
    sim_runs: number;
    sim_problems: number;
  };
  memories: Array<{
    id: string;
    scope: 'project' | 'global';
    category: string;
    importance: number;
    usage_count: number;
    helpful_count: number;
    unhelpful_count: number;
    tags: string[];
    aliases: string[];
    related_ids: string[];
    archived: boolean;
    content: string;
    created_at: string;
    last_accessed: string;
  }>;
  edges: Array<{ from: string; to: string }>;
  strategies: Array<{
    id: string;
    scope: 'project' | 'global';
    domain: string;
    effectiveness: number;
    usage_count: number;
    pattern: string;
    evidence: string;
  }>;
  conflicts: Array<{
    id: string;
    scope: 'project' | 'global';
    topic: string;
    status: string;
    resolution: string | null;
    perspectives: Array<{ memory_id: string; stance: string; confidence: number; evidence_count: number }>;
  }>;
  sim: {
    runs: Array<{
      id: string;
      domain: string;
      benchmark: string;
      policy_model: string;
      carried_from: unknown;
      problems: Array<{
        id: string;
        name: string;
        status: string;
        opened_round: number;
        attempts: Array<{
          attempt_id: string;
          round: number;
          status: string;
          accepted: boolean;
          what: string;
          passed: number;
          total: number;
        }>;
      }>;
    }>;
    scorecard: ReturnType<typeof renderEvolutionReport>['scorecard'];
    thrashing: ReturnType<SimService['getThrashingProblems']>;
  };
}

export function buildInspectSnapshot(
  vaultPath: string,
  globalVaultPath?: string,
): InspectSnapshot {
  const hub = new LayeredVaultHub(vaultPath, { globalVaultPath });
  try {
    hub.projectSync.ensureSynced();
    hub.globalSync?.ensureSynced();

    const projCounts = hub.projectSync.db.getCounts();
    const globCounts = hub.globalSync?.db.getCounts();

    const projMems = hub.projectSync.db
      .getAllMemories({ includeArchived: true })
      .map((m) => ({ ...m, scope: 'project' as const }));
    const globMems = (hub.globalSync?.db.getAllMemories({ includeArchived: true }) ?? []).map(
      (m) => ({ ...m, scope: 'global' as const }),
    );
    const allMems = [...projMems, ...globMems];

    const memIdSet = new Set(allMems.map((m) => m.id));
    const edges: Array<{ from: string; to: string }> = [];
    const seenEdge = new Set<string>();
    for (const m of allMems) {
      for (const rel of m.related_ids ?? []) {
        if (!memIdSet.has(rel)) continue;
        const key = m.id < rel ? `${m.id}::${rel}` : `${rel}::${m.id}`;
        if (!seenEdge.has(key)) {
          seenEdge.add(key);
          edges.push({ from: m.id, to: rel });
        }
      }
    }

    const strategies = [
      ...hub.projectSync.db.getAllStrategies().map((s) => ({ ...s, scope: 'project' as const })),
      ...(hub.globalSync?.db.getAllStrategies() ?? []).map((s) => ({
        ...s,
        scope: 'global' as const,
      })),
    ];

    const conflicts = [
      ...hub.projectSync.db.getAllConflicts().map((c) => ({ ...c, scope: 'project' as const })),
      ...(hub.globalSync?.db.getAllConflicts() ?? []).map((c) => ({
        ...c,
        scope: 'global' as const,
      })),
    ];

    const sim = new SimService(hub.projectSync);
    const runs = sim.listRuns().map((r) => ({
      id: r.id,
      domain: r.domain,
      benchmark: r.benchmark,
      policy_model: r.policy_model,
      carried_from: r.carried_from,
      problems: hub.projectSync.db.getSimProblems(r.id, true).map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        opened_round: p.opened_round,
        attempts: p.attempts.map((a) => ({
          attempt_id: a.attempt_id,
          round: a.round,
          status: a.status,
          accepted: a.accepted,
          what: a.what,
          passed: a.passed,
          total: a.total,
        })),
      })),
    }));

    const report = renderEvolutionReport(sim, hub.projectSync.vaultPath);

    return {
      vault_path: hub.projectSync.vaultPath,
      global_vault_path: hub.globalSync?.vaultPath ?? null,
      generated_at: new Date().toISOString(),
      counts: {
        memories: projCounts.memories + (globCounts?.memories ?? 0),
        archived_memories: projCounts.archived_memories + (globCounts?.archived_memories ?? 0),
        strategies: projCounts.strategies + (globCounts?.strategies ?? 0),
        conflicts: projCounts.conflicts + (globCounts?.conflicts ?? 0),
        active_conflicts: projCounts.active_conflicts + (globCounts?.active_conflicts ?? 0),
        sim_runs: projCounts.sim_runs,
        sim_problems: projCounts.sim_problems,
      },
      memories: allMems.map((m) => ({
        id: m.id,
        scope: m.scope,
        category: m.category,
        importance: m.importance,
        usage_count: m.usage_count,
        helpful_count: m.helpful_count,
        unhelpful_count: m.unhelpful_count,
        tags: m.tags,
        aliases: m.aliases ?? [],
        related_ids: m.related_ids ?? [],
        archived: m.archived,
        content: m.content,
        created_at: m.created_at,
        last_accessed: m.last_accessed,
      })),
      edges,
      strategies: strategies.map((s) => ({
        id: s.id,
        scope: s.scope,
        domain: s.domain,
        effectiveness: s.effectiveness,
        usage_count: s.usage_count,
        pattern: s.pattern,
        evidence: s.evidence,
      })),
      conflicts: conflicts.map((c) => ({
        id: c.id,
        scope: c.scope,
        topic: c.topic,
        status: c.status,
        resolution: c.resolution,
        perspectives: c.perspectives,
      })),
      sim: {
        runs,
        scorecard: report.scorecard,
        thrashing: sim.getThrashingProblems(),
      },
    };
  } finally {
    hub.close();
  }
}

function renderInspectHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>evo-engram — Local Vault Explorer</title>
  <style>
    :root { --bg: #faf8f4; --card: #ffffff; --ink: #1b222c; --muted: #5c6672; --border: #e5dfd5; --teal: #0f766e; --coral: #d95d39; --amber: #d98a1c; --blue: #3b6b9b; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    header { padding: 20px 28px; border-bottom: 1px solid var(--border); background: #fff; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 13px; font-family: ui-monospace, monospace; }
    .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #e6f4f1; color: var(--teal); }
    .badge.warn { background: #fdecea; color: var(--coral); }
    main { max-width: 1240px; margin: 0 auto; padding: 24px 28px 60px; display: grid; gap: 20px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; }
    .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
    .kpi .label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .kpi .val { font-size: 28px; font-weight: 700; margin-top: 4px; }
    .grid2 { display: grid; grid-template-columns: 1.3fr 1fr; gap: 20px; }
    @media (max-width: 900px) { .grid2 { grid-template-columns: 1fr; } }
    .panel { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
    .panel h2 { margin: 0 0 12px; font-size: 15px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    #graph { width: 100%; height: 340px; background: #fdfcf9; border: 1px solid var(--border); border-radius: 8px; }
    #search { width: 100%; padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; font-size: 14px; margin-bottom: 12px; }
    .list { display: grid; gap: 10px; max-height: 420px; overflow: auto; }
    .item { border: 1px solid var(--border); border-radius: 8px; padding: 12px; background: #fdfcf9; }
    .item .meta { font-size: 12px; color: var(--muted); display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
    .bar { height: 8px; background: #ede8df; border-radius: 99px; overflow: hidden; margin-top: 6px; }
    .bar > span { display: block; height: 100%; background: var(--teal); }
    .btn { border: 1px solid var(--border); background: #fff; padding: 7px 12px; border-radius: 8px; cursor: pointer; font-size: 13px; }
    .btn:hover { background: #f4efe6; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>evo-engram Local Explorer <span class="badge">READ-ONLY</span></h1>
      <div class="sub" id="vaultPath">Loading vault...</div>
    </div>
    <button class="btn" id="refreshBtn">Refresh Snapshot</button>
  </header>
  <main>
    <section class="kpis" id="kpis"></section>
    <section class="grid2">
      <div class="panel">
        <h2>Concept Knowledge Graph (Click Node to Inspect)</h2>
        <svg id="graph" viewBox="0 0 640 340"></svg>
        <div id="nodeDetail" style="margin-top:10px;font-size:13px;color:var(--muted)">Select a node above to view its full Markdown content and links.</div>
      </div>
      <div class="panel">
        <h2>SIM Evolution &amp; Cross-Model Scorecard</h2>
        <div id="simList" class="list"></div>
      </div>
    </section>
    <section class="grid2">
      <div class="panel">
        <h2>Memories</h2>
        <input id="search" type="search" placeholder="Filter memories by content, tag, alias, or scope..." />
        <div id="memList" class="list"></div>
      </div>
      <div class="panel">
        <h2>Strategies &amp; Active Conflicts</h2>
        <div id="stratList" class="list"></div>
      </div>
    </section>
  </main>
  <script>
    const CAT_COLORS = { technical: '#3b6b9b', preferences: '#0f766e', facts: '#d98a1c', general: '#6b7280' };
    let SNAP = null;
    function el(tag, attrs, text) {
      const n = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
      if (text !== undefined) n.textContent = String(text);
      return n;
    }
    function renderKpis(s) {
      const kpis = document.getElementById('kpis');
      kpis.textContent = '';
      const cards = [
        ['Active Memories', s.counts.memories],
        ['Strategies', s.counts.strategies],
        ['Active Conflicts', s.counts.active_conflicts],
        ['SIM Runs', s.counts.sim_runs],
        ['Thrashing Alerts', s.sim.thrashing.length],
      ];
      for (const [label, val] of cards) {
        const d = el('div', { class: 'kpi' });
        d.append(el('div', { class: 'label' }, label), el('div', { class: 'val' }, val));
        kpis.append(d);
      }
    }
    function renderGraph(s) {
      const svg = document.getElementById('graph');
      svg.textContent = '';
      const active = s.memories.filter((m) => !m.archived).slice(0, 36);
      const pos = new Map();
      const cx = 320, cy = 170;
      active.forEach((m, idx) => {
        const ring = idx < 12 ? 95 : 145;
        const countInRing = idx < 12 ? Math.min(12, active.length) : Math.max(1, active.length - 12);
        const angle = ((idx < 12 ? idx : idx - 12) / countInRing) * Math.PI * 2 - Math.PI / 2;
        pos.set(m.id, { x: cx + Math.cos(angle) * ring * 1.4, y: cy + Math.sin(angle) * ring * 0.92, m });
      });
      const ns = 'http://www.w3.org/2000/svg';
      for (const e of s.edges) {
        const a = pos.get(e.from), b = pos.get(e.to);
        if (!a || !b) continue;
        const line = document.createElementNS(ns, 'line');
        line.setAttribute('x1', a.x); line.setAttribute('y1', a.y);
        line.setAttribute('x2', b.x); line.setAttribute('y2', b.y);
        line.setAttribute('stroke', '#c9c1b4'); line.setAttribute('stroke-width', '1.6');
        svg.append(line);
      }
      for (const [id, p] of pos.entries()) {
        const g = document.createElementNS(ns, 'g');
        g.style.cursor = 'pointer';
        const c = document.createElementNS(ns, 'circle');
        c.setAttribute('cx', p.x); c.setAttribute('cy', p.y);
        c.setAttribute('r', String(7 + Math.round(p.m.importance * 6)));
        c.setAttribute('fill', CAT_COLORS[p.m.category] || '#6b7280');
        c.setAttribute('stroke', p.m.scope === 'global' ? '#1b222c' : '#fff');
        c.setAttribute('stroke-width', '2');
        const t = document.createElementNS(ns, 'text');
        t.setAttribute('x', p.x); t.setAttribute('y', p.y + 22);
        t.setAttribute('text-anchor', 'middle'); t.setAttribute('font-size', '10'); t.setAttribute('fill', '#4b5563');
        t.textContent = (p.m.tags[0] || p.m.category).slice(0, 12);
        g.append(c, t);
        g.addEventListener('click', () => {
          const box = document.getElementById('nodeDetail');
          box.textContent = '[' + p.m.scope + '/' + p.m.category + '] ' + id + ' — ' + p.m.content + (p.m.aliases.length ? ' | aliases: ' + p.m.aliases.join(', ') : '');
        });
        svg.append(g);
      }
    }
    function renderSim(s) {
      const box = document.getElementById('simList');
      box.textContent = '';
      if (s.sim.runs.length === 0) {
        box.append(el('div', { class: 'item' }, 'No SIM runs recorded yet.'));
        return;
      }
      for (const r of s.sim.runs) {
        const card = el('div', { class: 'item' });
        const meta = el('div', { class: 'meta' });
        meta.append(el('strong', {}, r.id), el('span', {}, r.domain + ' / ' + r.policy_model));
        card.append(meta);
        for (const p of r.problems) {
          const last = p.attempts[p.attempts.length - 1];
          const pct = last && last.total > 0 ? Math.round((last.passed / last.total) * 100) : 0;
          const row = el('div', { style: 'margin-top:6px;font-size:13px' });
          row.append(
            el('span', { class: p.status === 'thrashing' ? 'badge warn' : 'badge' }, p.id + ' ' + p.status),
            el('span', { style: 'margin-left:8px' }, p.name + ' (' + p.attempts.length + ' attempts' + (last && last.total ? ', ' + pct + '% pass' : '') + ')')
          );
          const bar = el('div', { class: 'bar' });
          bar.append(el('span', { style: 'width:' + pct + '%' }));
          row.append(bar);
          card.append(row);
        }
        box.append(card);
      }
    }
    function renderMemories(s, filter) {
      const box = document.getElementById('memList');
      box.textContent = '';
      const q = (filter || '').trim().toLowerCase();
      const rows = s.memories.filter((m) => !q || (m.content + ' ' + m.tags.join(' ') + ' ' + m.aliases.join(' ') + ' ' + m.scope).toLowerCase().includes(q));
      for (const m of rows) {
        const card = el('div', { class: 'item' });
        const meta = el('div', { class: 'meta' });
        meta.append(
          el('span', { class: 'badge' }, m.scope + '/' + m.category),
          el('span', {}, m.id),
          el('span', {}, 'imp=' + m.importance.toFixed(2) + ' uses=' + m.usage_count)
        );
        if (m.archived) meta.append(el('span', { class: 'badge warn' }, 'archived'));
        card.append(meta, el('div', {}, m.content));
        box.append(card);
      }
    }
    function renderStratsAndConflicts(s) {
      const box = document.getElementById('stratList');
      box.textContent = '';
      for (const c of s.conflicts) {
        const card = el('div', { class: 'item' });
        card.append(el('div', { class: 'meta' }, '[CONFLICT:' + c.status + '] ' + c.id), el('div', {}, c.topic));
        box.append(card);
      }
      for (const st of s.strategies) {
        const card = el('div', { class: 'item' });
        card.append(el('div', { class: 'meta' }, '[STRATEGY eff=' + st.effectiveness.toFixed(2) + '] ' + st.domain), el('div', {}, st.pattern));
        box.append(card);
      }
      if (box.childElementCount === 0) box.append(el('div', { class: 'item' }, 'No strategies or conflicts yet.'));
    }
    async function load() {
      const res = await fetch('/api/snapshot');
      SNAP = await res.json();
      document.getElementById('vaultPath').textContent = SNAP.vault_path + (SNAP.global_vault_path ? ' + global: ' + SNAP.global_vault_path : '');
      renderKpis(SNAP);
      renderGraph(SNAP);
      renderSim(SNAP);
      renderMemories(SNAP, document.getElementById('search').value);
      renderStratsAndConflicts(SNAP);
    }
    document.getElementById('search').addEventListener('input', (e) => SNAP && renderMemories(SNAP, e.target.value));
    document.getElementById('refreshBtn').addEventListener('click', load);
    load();
  </script>
</body>
</html>`;
}

export function createInspectServer(options: {
  vaultPath: string;
  globalVaultPath?: string;
}): http.Server {
  const html = renderInspectHtml();
  return http.createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Read-only explorer: only GET is allowed' }));
      return;
    }

    const url = (req.url ?? '/').split('?')[0];
    if (url === '/api/snapshot') {
      try {
        const snap = buildInspectSnapshot(options.vaultPath, options.globalVaultPath);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(snap));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (url === '/' || url === '/index.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });
}
