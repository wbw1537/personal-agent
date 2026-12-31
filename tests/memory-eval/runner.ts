import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../../src/memory.js';
import { research } from '../../src/recall.js';
import { memoryRequest } from '../../sandbox/agent-sandbox/memory.mjs';
import { suite, type Scenario } from './fixtures.js';

const flags = process.argv.slice(2);
const agent = flags.includes('--agent');
const enhanced = flags.includes('--enhanced');
const primaryOnly = flags.includes('--primary-only');
type Evidence = { ref: string; text: string; id: number };
const has = (text: string, key: string) => text.toLowerCase().includes(key.toLowerCase());

// Opt-in only. Synthetic questions, fixed free model, no tools, redirects or paid fallback.
async function complete(system: string, input: string, signal: AbortSignal) {
  const token = process.env.OPENROUTER_APIKEY;
  if (!token) throw Error('Missing configured OpenRouter key');
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST', signal, redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'nvidia/nemotron-3-ultra-550b-a55b:free', temperature: 0, reasoning: { enabled: false },
      provider: { max_price: { prompt: 0, completion: 0 } },
      messages: [{ role: 'system', content: system }, { role: 'user', content: input }], max_tokens: 4096 }),
  }).catch(() => { throw Error('Model transport failed'); });
  if (!response.ok) throw Error('Model HTTP ' + response.status);
  const data = await response.json() as any;
  const reply = data.choices?.[0];
  if (reply?.finish_reason !== 'stop' || typeof reply.message.content !== 'string') throw Error('Incomplete model response');
  return { stopReason: 'stop', content: [{ type: 'text', text: reply.message.content }], usage: {
    input: data.usage.prompt_tokens, output: data.usage.completion_tokens, cached: data.usage.prompt_tokens_details?.cached_tokens ?? 0,
  } };
}

function plan(s: Scenario, seen: Evidence[], round: number) {
  if (!round) {
    const terms = primaryOnly && s.group === 'synonym' ? s.terms.slice(0, 1) : s.terms;
    if (s.note) return { searches: [{ source: 'notes', query: terms[0] }] };
    return { searches: terms.map(query => ({ source: 'history', query, ...(enhanced && s.month &&
      { from: s.month + '-01', to: '2026-03-01' }) })) };
  }
  if (s.context && round === 1) {
    const hit = seen.find(e => e.ref.includes(' user '));
    if (hit) return { searches: [enhanced ? { source: 'expand', evidence: hit.id }
      : { source: 'episode', id: hit.ref.split(' ')[1] }] };
  }
  return { summary: '', evidence: seen.slice(0, 6).map(e => e.id) };
}

async function run(s: Scenario, root: string) {
  const store = new MemoryStore('synthetic');
  const workspace = join(root, s.id);
  try {
    for (const row of s.rows) {
      const t = Date.parse(row.day + 'T09:00:00+08:00');
      store.ensureEpisode(row.id, t);
      row.messages.forEach((m, n) => store.recordTranscript({ entry_id: row.id + '-' + n, episode_id: row.id,
        role: m.startsWith('U:') ? 'user' : 'assistant', text: m.slice(2), timestamp: t + n }));
      store.finishEpisode(row.id, row.summary, t + row.messages.length);
    }
    if (s.forbidden) store.recordTranscript({ entry_id: 'subagent:secret', role: 'assistant',
      text: s.terms[0] + '资产编号' + s.forbidden, timestamp: Date.now() });
    if (s.note) {
      await mkdir(join(workspace, 'memory'), { recursive: true });
      await writeFile(join(workspace, 'memory', 'project.md'), s.note);
    }
    const signal = AbortSignal.timeout(90_000);
    let calls = 0, input = 0, output = 0, cached = 0;
    let seen: Evidence[] = [];
    const target = { modelId: 'evaluation', model: { maxTokens: 4096 }, maxTokens: 4096, thinkingLevel: 'off',
      async complete(_: unknown, ctx: any) {
        const content = ctx.messages[0].content;
        assert.ok(!s.forbidden || !content.includes(s.forbidden), 'Private history reached planner');
        seen = JSON.parse(content).evidence.filter((e: Evidence) => !['MEMORY.md','WORKING.md'].includes(e.ref));
        assert.ok(++calls <= 3);
        if (!agent) return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(plan(s, seen, calls - 1)) }] };
        const response = await complete(ctx.systemPrompt, content, signal);
        input += response.usage.input;
        output += response.usage.output;
        cached += response.usage.cached;
        return response;
      } };
    const start = performance.now();
    const result = await research(s.question, { store, signal, target: target as any, redact: v => v, sources: {
      notes: {
        search: query => memoryRequest(workspace, { op: 'search', query }, signal),
        read: (path, _, offset = 0) => memoryRequest(workspace, { op: 'read', path, offset }, signal),
        write: async () => { throw Error('Unexpected note write'); },
      },
      graph: async () => {
        if (s.offline) throw Error('Offline');
        return { text: '[]', truncated: false };
      },
    } });
    const ms = performance.now() - start;
    assert.ok(!s.forbidden || !JSON.stringify(result).includes(s.forbidden));
    const hit = (e: { text: string }) => s.required.some(w => has(e.text, w));
    const rank = seen.findIndex(hit) + 1;
    const coverage = (k: number) => s.required.length
      ? s.required.filter(w => seen.slice(0, k).some(e => has(e.text, w))).length / s.required.length : null;
    const supported = s.required.every(w => result.evidence.some(e => has(e.text, w)));
    const correct = s.required.length ? supported && s.required.every(w => has(result.summary, w))
      : result.status !== 'found' && !result.summary;
    return { id: s.id, group: s.group, split: s.holdout ? 'holdout' : 'dev',
      r6: coverage(6), r12: coverage(12), rr: s.required.length ? (rank ? 1 / rank : 0) : null,
      candidates: seen.length, calls, ms, input, output, cached, status: result.status,
      relevant: result.evidence.filter(hit).length, selected: result.evidence.length,
      ...(agent && { correct, staleMention: !!s.stale && has(result.summary, s.stale), answer: result.summary, refs: result.evidence.map(e => e.ref) }) };
  } finally { store.close(); }
}

type Score = Awaited<ReturnType<typeof run>>;
function report(rows: Score[]) {
  const mean = (key: 'r6' | 'r12' | 'rr' | 'calls' | 'input' | 'output' | 'cached') => {
    const values = rows.map(r => r[key]).filter(v => v !== null);
    return values.length ? +(values.reduce((a,b) => a+b, 0) / values.length).toFixed(4) : null;
  };
  const time = rows.map(r => r.ms).sort((a,b) => a-b);
  console.log(JSON.stringify({ n: rows.length, scored: rows.filter(r => r.r6 !== null).length,
    r6: mean('r6'), r12: mean('r12'), mrr: mean('rr'), calls: mean('calls'),
    p50: +time[Math.ceil(rows.length * .5)-1]!.toFixed(2), p95: +time[Math.ceil(rows.length * .95)-1]!.toFixed(2),
    ...(agent && { correct: rows.filter(r => r.correct).length, input: mean('input'), output: mean('output'),
      cached: mean('cached'), relevant: rows.reduce((a,r) => a+r.relevant,0), selected: rows.reduce((a,r) => a+r.selected,0) }) }));
}
const root = await mkdtemp(join(tmpdir(), 'recall-fixture-'));
try {
  assert.equal(new Set(suite.map(s => s.id)).size, 100);
  const rows: Score[] = [];
  if (agent && !process.env.OPENROUTER_APIKEY) throw Error('Missing configured OpenRouter key');
  let failures = 0, attempted = 0;
  for (const s of suite) {
    if (agent && !s.live || flags.includes('--dev') && s.holdout) continue;
    const only = flags.find(f => f.startsWith('--only='))?.slice(7).split(',');
    if (only && !only.includes(s.id)) continue;
    if (agent && attempted) await new Promise(resolve => setTimeout(resolve, 6500));
    attempted++;
    const score = await run(s, root).catch(error => {
      if (!agent || error instanceof assert.AssertionError) throw error;
      if (error.name === 'ZodError') console.log(JSON.stringify({ issues: error.issues.map(
        ({ code, path }: { code: string; path: unknown[] }) => ({ code, path })) }));
      const message = String(error.message);
      console.log(JSON.stringify({ failed: s.id, reason: /^Model HTTP [0-9]+$/.test(message) ? message :
        ['Model transport failed', 'Incomplete model response', 'Recall exceeded search budget', 'Unknown evidence ID',
          'Invalid recall JSON', 'Invalid recall search plan']
          .includes(message) ? message : error.name }));
      if (/^Model HTTP (401|403|402)$/.test(message)) throw Error('Model channel unavailable');
      return null;
    });
    if (!score) {
      if (++failures >= 3) throw Error('Stop after three failed real cases');
      continue;
    }
    failures = 0;
    rows.push(score);
    if (agent || flags.includes('--detail')) console.log(JSON.stringify(score));
  }
  assert.ok(rows.length);
  report(rows);
  if (attempted > rows.length) {
    console.log(JSON.stringify({ attempted, failed: attempted - rows.length, completed: rows.length }));
    process.exitCode = 1;
  }
} finally { await rm(root, { recursive: true, force: true }); }
