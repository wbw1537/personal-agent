import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Runner, Turn } from '../src/contract.js';
import { agentServer } from '../src/http.js';
import { MemoryManager } from '../src/memory.js';
import { piRunner } from '../src/pi.js';
import { emptyMemory } from '../src/state-documents.js';

const principal = 'wbw1537';
const token = 'fixture-episode-token-4e8229';
const basic: Turn = { version: 1, principalId: principal, sessionId: 'desk', text: 'hello', request: 'chat',
  inputMode: 'text', replyModes: ['text'], state: {} };

type Request = {
  model: string;
  messages: { role: string; content: string | { text: string }[] | null }[];
  tools?: { function: { name: string } }[];
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: string;
};
const text = (content: Request['messages'][number]['content']) => typeof content === 'string'
  ? content : content?.map(part => part.text).join('') ?? '';
const latest = (body: Request) => text(body.messages.at(-1)!.content);
const all = (body: Request) => body.messages.map(message => text(message.content)).join('\n');
const isReflection = (body: Request) => text(body.messages[0]!.content).startsWith('Write an episode reflection');
const prefix = (body: Request) => JSON.stringify({ prompt: body.messages.filter(message => message.role === 'system'), tools: body.tools });

async function listen(t: TestContext, server: Server) {
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function reply(res: ServerResponse, content?: string, tools?: { name: string; args: object }[]) {
  if (res.destroyed) return;
  const chunk = (choices: unknown[], usage?: object) => 'data: ' + JSON.stringify({
    id: 'episode-fixture', object: 'chat.completion.chunk', created: 1, model: 'flash-fixture', choices, usage,
  }) + '\n\n';
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(chunk([{ index: 0, delta: {
    role: 'assistant', content,
    tool_calls: tools?.map((tool, index) => ({
      index, id: 'episode_' + index, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) },
    })),
  }, finish_reason: null }]));
  res.write(chunk([{ index: 0, delta: {}, finish_reason: tools ? 'tool_calls' : 'stop' }]));
  res.write(chunk([], { prompt_tokens: 42, completion_tokens: 12, total_tokens: 54 }));
  res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext, handler: (body: Request, res: ServerResponse) => unknown, idle = 250) {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-episodes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: Request[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request;
    requests.push(body);
    await handler(body, res);
  });
  const baseUrl = (await listen(t, model)) + '/v1';
  const env: NodeJS.ProcessEnv = {
    HOMEVIEW_PI_MODELS: JSON.stringify({
      voice: { provider: 'episode-fixture', model: 'flash-fixture', baseUrl, thinkingLevel: 'off', apiKeyEnv: 'K' },
      text: { provider: 'episode-fixture', model: 'flash-fixture', baseUrl, thinkingLevel: 'high', maxTokens: 4000, apiKeyEnv: 'K' },
    }),
    K: 'fixture-key', HOMEVIEW_PI_SESSION_DIR: dir, HOMEVIEW_EPISODE_IDLE_MS: String(idle),
  };
  const state = await MemoryManager.open(env);
  t.after(() => state.close());
  const store = state.store(principal);
  return { dir, env, requests, store };
}

async function waitFor<T>(read: () => T | undefined, timeout = 4000): Promise<T> {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    await delay(5, undefined, { signal });
  }
}

async function start(t: TestContext, env: NodeJS.ProcessEnv) {
  const run = await piRunner(env);
  t.after(() => run.close?.());
  return run;
}

function ask(run: Runner, message: string, extra?: Partial<Turn>) {
  return run({ ...basic, text: message, ...extra }, AbortSignal.timeout(5000));
}

function closed(store: Awaited<ReturnType<typeof fixture>>['store'], id: string) {
  const episode = store.episode(id);
  return episode?.status === 'closed' ? episode : undefined;
}

test('light idle close has no reflection and the next episode gets one ordered bootstrap with a static foreground prefix', async t => {
  const f = await fixture(t, (body, res) => reply(res, 'Answer for ' + latest(body).split('\n').at(-1)), 250);
  f.store.documents.patchMemory({ section: 'Communication Preferences', op: 'add', content: 'Prefer concise answers.' });
  f.store.documents.updateWorking('Current garden plan.');
  f.store.recordInboxEvent({ id: 'boot-inbox', source: 'subagent:fixture', isTrigger: false, notified: true,
    status: 'completed', summary: 'Outbox result ready.' });
  const run = await start(t, f.env);

  await ask(run, 'First light question');
  await ask(run, 'Second light question', { model: 'episode-fixture/flash-fixture', thinkingLevel: 'medium' });
  assert.equal(f.requests[1]?.reasoning_effort, 'medium');
  const first = f.store.managedEpisodes('active')[0]!;
  assert.equal(first.turn_count, 2);
  assert.ok(first.token_estimate > 0 && first.token_estimate < 2500);
  assert.equal(first.wrote_state, 0);
  assert.deepEqual(f.store.listUnseenInbox(principal), []);
  const jsonl = (await readFile(first.jsonl_path!, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const bootstrap = jsonl[1];
  assert.equal(bootstrap.customType, 'episode_bootstrap');
  assert.equal(bootstrap.display, false);
  assert.match(bootstrap.content, /<episode_bootstrap>\n<core_memory bytes="\d+" limit="6144">[\s\S]*<\/core_memory>\n<working_state>[\s\S]*<\/working_state>\n<unseen_inbox>[\s\S]*<\/unseen_inbox>\n<recent_tail>/);
  assert.match(bootstrap.content, /Prefer concise answers\.[\s\S]*Current garden plan\.[\s\S]*Outbox result ready\./);
  assert.equal(jsonl.filter(entry => entry.type === 'custom_message').length, 1);
  assert.equal((await stat(first.jsonl_path!)).mode & 0o777, 0o600);
  assert.equal((await stat(join(f.dir, 'episodes', principal))).mode & 0o777, 0o700);

  f.store.recordInboxEvent({ id: 'later-inbox', source: 'subagent:late', isTrigger: false, notified: false,
    status: 'completed', summary: 'Late result ready.' });
  const archived = await waitFor(() => closed(f.store, first.episode_id));
  assert.equal(f.requests.length, 2);
  assert.match(archived.recent_tail, /User: First light question\nAssistant: Answer for First light question[\s\S]*User: Second light question/);
  assert.ok(archived.recent_tail.length <= 6000);
  assert.doesNotMatch(archived.recent_tail, /<turn_meta>|toolResult/);

  await ask(run, 'Question after idle');
  const newEpisode = f.store.managedEpisodes('active')[0]!;
  assert.notEqual(newEpisode.episode_id, first.episode_id);
  assert.match(all(f.requests[2]!), /Late result ready\.[\s\S]*<recent_tail>[\s\S]*Second light question/);
  await run.runSubagent!({ principalId: principal, source: 'subagent:fixture', task: 'Standalone check',
    notifyOnComplete: false }, AbortSignal.timeout(5000));
  assert.doesNotMatch(all(f.requests[3]!), /Prefer concise answers|Current garden plan|Late result ready/);
  const foreground = f.requests[0]!;
  const system = foreground.messages.filter(message => message.role === 'system').map(message => text(message.content)).join('\n');
  assert.match(system, /MEMORY\.md.*WORKING\.md.*recent topics/);
  assert.match(system, /history_search.*original wording/);
  assert.match(system, /Markdown Notes in \/workspace\/memory\/.*relevant sections/);
  assert.match(system, /Knowledge Graph via Knowledge MCP/);
  assert.doesNotMatch(system, /1-line pointer in MEMORY|Prefer concise answers|Current garden plan/);
  assert.match(all(foreground), /<model>\s*The leading turn_meta identifies the selected model\..*runtime status.*\s*<\/model>/);
  assert.ok(f.requests.slice(0, 3).every(request => prefix(request) === prefix(foreground)));
  assert.equal(prefix(f.requests[3]!), prefix({ ...foreground,
    tools: foreground.tools?.filter(tool => !['render_a2ui', 'read_attachment', 'recall', 'recall_wait', 'notify_user', 'work_context'].includes(tool.function.name) && !tool.function.name.startsWith('subagent_')) }));
  await run.close?.();
});

test('substantive idle reflection runs once per close and safely applies document changes above the watermark', async t => {
  let reflections = 0;
  const f = await fixture(t, (body, res) => {
    if (isReflection(body)) {
      reflections++;
      assert.match(text(body.messages[0]!.content), /80% watermark/);
      assert.match(text(body.messages[0]!.content), /recent topics with short references/);
      assert.match(text(body.messages[0]!.content), /cannot read or change them here/);
      if (reflections === 1) assert.match(text(body.messages[0]!.content), /WORKING.md uses 4080 of 4096 UTF-8 bytes.*3000/);
      else assert.doesNotMatch(text(body.messages[0]!.content), /WORKING.md uses/);
      assert.equal(body.max_completion_tokens ?? body.max_tokens, 4000);
      assert.equal(body.reasoning_effort, 'high');
      assert.equal(body.tools, undefined);
      const consolidatedMemoryMd = reflections === 1 ? emptyMemory :
        emptyMemory.replace('## Identity & Profile\n', '## Identity & Profile\n- ' + 'C'.repeat(4020) + '\n');
      return reply(res, JSON.stringify({
        episodeSummary: 'Garden decisions reflection ' + reflections, workingMd: 'Review garden outline ' + reflections,
        memoryOps: [{ section: 'Behavioral Guardrails', op: 'add', content: 'Ask before changing irrigation.' }],
        consolidatedMemoryMd,
      }));
    }
    if (body.messages.at(-1)?.role === 'tool') return reply(res, 'Updated.');
    return reply(res, undefined, [{ name: 'update_state', args: { action: 'update_working',
      content: reflections ? 'Tentative garden outline.' : '花'.repeat(1360) } }]);
  }, 140);
  f.store.documents.patchMemory({ section: 'Identity & Profile', op: 'add', content: 'A'.repeat(5000) });
  const run = await start(t, f.env);
  const address = await listen(t, agentServer(run, token));
  const turn = (message: string) => fetch(address + '/v1/turn', { method: 'POST', headers: {
    Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ ...basic, text: message }), signal: AbortSignal.timeout(5000) });
  for (let i = 1; i <= 2; i++) {
    assert.equal((await turn('Write working state ' + i)).status, 200);
    const open = f.store.managedEpisodes('active')[0]!;
    assert.equal(open.wrote_state, 1);
    const archive = await waitFor(() => closed(f.store, open.episode_id));
    assert.match(archive.summary, new RegExp('Garden decisions reflection ' + i));
    assert.equal(f.store.state().workingMd, 'Review garden outline ' + i);
    assert.match(f.store.state().memoryMd, /Ask before changing irrigation/);
    assert.equal(reflections, i);
    if (i === 1) assert.ok(f.store.state().memoryMd.includes('A'.repeat(5000)));
    else assert.ok(f.store.state().memoryMd.includes('C'.repeat(4020)));
  }
  assert.equal(f.store.historySearch({ query: 'Garden decisions', limit: 2 }).episodes.length, 2);
  const db = new DatabaseSync(join(f.dir, 'memory', principal + '.sqlite3'), { readOnly: true });
  try {
    assert.ok(db.prepare("SELECT count(*) AS n FROM doc_revisions WHERE reason='episode_reflection'").get()?.n === 4);
  } finally { db.close(); }
  await run.close?.();
});

test('mailbox preempts active reflection and the foreground resumes the same episode without partial writes', async t => {
  const reflecting = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = await fixture(t, async (body, res) => {
    if (!isReflection(body)) return reply(res, 'Continuity fixture reply.');
    res.on('close', () => aborted.resolve());
    reflecting.resolve();
    await release.promise;
    reply(res, JSON.stringify({ episodeSummary: 'Discarded summary', workingMd: 'Discarded work',
      memoryOps: [{ section: 'Behavioral Guardrails', op: 'add', content: 'Discarded memory' }] }));
  }, 220);
  f.store.documents.updateWorking('Baseline work');
  const before = f.store.documents.reflectionSnapshot();
  const run = await start(t, f.env);
  const base = await listen(t, agentServer(run, token));
  const post = (message: string) => fetch(base + '/v1/turn', { method: 'POST', headers: {
    Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ ...basic, text: message }), signal: AbortSignal.timeout(4000) });
  for (const question of ['Episode question one', 'Episode question two', 'Episode question three']) {
    const response = await post(question);
    assert.equal(response.status, 200);
    await response.json();
  }
  const id = f.store.managedEpisodes('active')[0]!.episode_id;
  await Promise.race([reflecting.promise, delay(3500, undefined, { ref: false }).then(() => { throw Error('reflection did not start'); })]);
  assert.equal(f.store.episode(id)?.status, 'reflecting');
  const response = await post('Interrupt reflection now');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, 'Continuity fixture reply.');
  await aborted.promise;
  release.resolve();
  assert.equal(f.store.episode(id)?.status, 'open');
  assert.equal(f.store.episode(id)?.summary, '');
  assert.equal(f.store.episode(id)?.turn_count, 4);
  assert.deepEqual(f.store.documents.reflectionSnapshot(), before);
  const latestForeground = f.requests.filter(request => !isReflection(request)).at(-1)!;
  assert.match(all(latestForeground), /Episode question one/);
  assert.equal(all(latestForeground).match(/<episode_bootstrap>/g)?.length, 1);
  await run.close?.();
});

test('restart resumes a recent episode and stale reflecting history closes asynchronously without overwriting newer state', async t => {
  const catchup = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const f = await fixture(t, async (body, res) => {
    if (isReflection(body)) {
      catchup.resolve();
      await release.promise;
      return reply(res, JSON.stringify({ episodeSummary: 'Restart catchup indexed', workingMd: 'Stale overwrite',
        memoryOps: [{ section: 'Identity & Profile', op: 'add', content: 'Stale reflection bullet' }] }));
    }
    if (body.messages.at(-1)?.role === 'tool') return reply(res, 'New state saved.');
    if (latest(body).endsWith('New episode state write')) return reply(res, undefined, [{
      name: 'update_state', args: { action: 'update_working', content: 'Fresh working state' },
    }]);
    return reply(res, 'A remembered answer.');
  }, 60_000);
  const initial = await start(t, f.env);
  await ask(initial, 'Old first question');
  await ask(initial, 'Old second question');
  const old = f.store.managedEpisodes('active')[0]!;
  await initial.close?.();

  const resumed = await start(t, f.env);
  await ask(resumed, 'Old third question');
  assert.equal(f.store.managedEpisodes('active')[0]!.episode_id, old.episode_id);
  assert.match(all(f.requests.at(-1)!), /Old first question/);
  await resumed.close?.();

  const db = new DatabaseSync(join(f.dir, 'memory', principal + '.sqlite3'));
  db.prepare("UPDATE episodes SET updated_at=?, status='reflecting' WHERE episode_id=?").run(Date.now() - 120_000, old.episode_id);
  db.close();
  const restarted = await start(t, f.env);
  const turn = await ask(restarted, 'New episode state write');
  assert.equal(turn.text, 'New state saved.');
  await catchup.promise;
  assert.equal(f.store.episode(old.episode_id)?.status, 'closing');
  assert.notEqual(f.store.managedEpisodes('active')[0]!.episode_id, old.episode_id);
  assert.match(all(f.requests.filter(request => !isReflection(request)).at(-1)!), /<recent_tail>[\s\S]*Old third question/);
  assert.equal(f.store.state().workingMd, 'Fresh working state');
  release.resolve();
  const archived = await waitFor(() => closed(f.store, old.episode_id));
  assert.equal(archived.summary, 'Restart catchup indexed');
  assert.equal(f.store.state().workingMd, 'Fresh working state');
  assert.doesNotMatch(f.store.state().memoryMd, /Stale reflection/);
  assert.equal(f.requests.filter(isReflection).length, 1);
  await restarted.close?.();
});

test('the flat timeline is archived once and timeline mode reopens a private rollback copy', async t => {
  const f = await fixture(t, (body, res) => reply(res, 'Archive fixture reply.'), 120);
  await assert.rejects(piRunner({ HOMEVIEW_LIFECYCLE: 'rotate' }), /HOMEVIEW_LIFECYCLE.*episode or timeline/);
  await assert.rejects(piRunner({ HOMEVIEW_EPISODE_IDLE_MS: '0' }), /HOMEVIEW_EPISODE_IDLE_MS/);
  const flat = join(f.dir, principal + '.jsonl');
  const archive = join(f.dir, '.legacy-sessions', principal + '.jsonl');
  const timelineEnv = { ...f.env, HOMEVIEW_LIFECYCLE: 'timeline' };
  const legacy = await start(t, timelineEnv);
  await ask(legacy, 'Original flat timeline question');
  const original = await readFile(flat, 'utf8');
  await legacy.close?.();

  const migrated = await start(t, f.env);
  assert.equal(await readFile(archive, 'utf8'), original);
  await assert.rejects(readFile(flat), { code: 'ENOENT' });
  await ask(migrated, 'New episode after archive');
  assert.match(all(f.requests.at(-1)!), /<recent_tail>[\s\S]*Original flat timeline question/);
  await migrated.close?.();

  const rolledBack = await start(t, timelineEnv);
  await ask(rolledBack, 'Appended rollback timeline question');
  await delay(170);
  assert.match(all(f.requests.at(-1)!), /Original flat timeline question/);
  assert.doesNotMatch(all(f.requests.at(-1)!), /<episode_bootstrap>/);
  const copy = await readFile(flat, 'utf8');
  assert.match(copy, /Appended rollback timeline question/);
  assert.equal(await readFile(archive, 'utf8'), original);
  await rolledBack.close?.();

  const again = await start(t, f.env);
  assert.equal(await readFile(flat, 'utf8'), copy);
  assert.ok((await readdir(join(f.dir, '.legacy-sessions'))).includes('.episode-migrated'));
  await again.close?.();
});

test('failed first turns retain their bootstrap inbox until a successful turn commits it', async t => {
  const f = await fixture(t, (body, res) => {
    reply(res, latest(body).endsWith('First turn fails') ? ' ' : 'Recovered.');
  }, 30_000);
  f.store.recordInboxEvent({ id: 'after-abort', source: 'subagent:fixture', isTrigger: false, notified: false,
    status: 'completed', summary: 'A durable task result.' });
  const first = await start(t, f.env);
  await assert.rejects(ask(first, 'First turn fails'), { category: 'empty_turn' });
  const open = f.store.managedEpisodes('active')[0]!;
  assert.equal(f.store.listUnseenInbox(principal).length, 1);
  await first.close?.();

  const restarted = await start(t, f.env);
  assert.equal((await ask(restarted, 'Continue after reconnect')).text, 'Recovered.');
  assert.deepEqual(f.store.listUnseenInbox(principal), []);
  assert.equal(f.store.managedEpisodes('active')[0]?.episode_id, open.episode_id);
  const jsonl = await readFile(open.jsonl_path!, 'utf8');
  assert.equal(jsonl.match(/"customType":"episode_bootstrap"/g)?.length, 1);
  assert.match(all(f.requests.at(-1)!), /A durable task result/);
  await restarted.close?.();
});

test('a single long turn is substantive and escaped recent dialogue stays within its token estimate budget', async t => {
  let reflections = 0;
  const f = await fixture(t, (body, res) => {
    if (isReflection(body)) {
      reflections++;
      return reply(res, JSON.stringify({ episodeSummary: 'Long output summarized.' }));
    }
    return reply(res, 'A&'.repeat(6000) + '🌱');
  }, 190);
  const run = await start(t, f.env);
  await ask(run, 'Q<'.repeat(3800));
  const open = f.store.managedEpisodes('active')[0]!;
  assert.equal(open.turn_count, 1);
  assert.equal(open.wrote_state, 0);
  assert.ok(open.token_estimate >= 2500);
  await waitFor(() => closed(f.store, open.episode_id));
  assert.equal(reflections, 1);
  await ask(run, 'Next question.');
  const context = all(f.requests.filter(request => !isReflection(request)).at(-1)!);
  const tail = /<recent_tail>\n([\s\S]*?)\n<\/recent_tail>/.exec(context)?.[1];
  assert.ok(tail && tail.includes('User: Q&lt;') && tail.includes('Assistant: A&amp;'));
  assert.ok(tail.length <= 6000);
  await run.close?.();
});

test('reflection logs error reasons, caps retries, and falls back to closing without infinite loops', async t => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (msg: unknown) => { warnings.push(String(msg)); });
  let attempts = 0;
  const f = await fixture(t, (body, res) => {
    if (isReflection(body)) {
      attempts++;
      return reply(res, 'not valid json at all');
    }
    return reply(res, 'A'.repeat(6000));
  }, 80);
  const { EpisodeManager } = await import('../src/episodes.js');
  const { loadModelPool } = await import('../src/models.js');
  const { InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
  });
  const pool = await loadModelPool(f.env, modelRuntime);
  const manager = new EpisodeManager({
    cwd: f.dir,
    directory: join(f.dir, 'sessions'),
    idleMs: 40,
    reflectionRetryDelaysMs: [30, 30, 30],
    getStore: () => f.store,
    target: pool.resolveAlias(pool.routes.text),
    onClose: () => {},
  });
  t.after(() => manager.close());
  const session = await manager.open(principal);
  const id = session.getSessionId();
  f.store.recordTranscript({ entry_id: 'u1', episode_id: id, timestamp: Date.now(), role: 'user', text: 'Substantive question ' + 'x'.repeat(6000) });
  f.store.recordTranscript({ entry_id: 'a1', episode_id: id, timestamp: Date.now() + 1, role: 'assistant', text: 'Substantive answer ' + 'y'.repeat(6000) });
  manager.settled(principal, session);
  const archive = await waitFor(() => closed(f.store, id), 5000);
  assert.equal(attempts, 3);
  assert.equal(archive.status, 'closed');
  assert.ok(warnings.some(w => w.includes('episode_reflection_failed') && w.includes('"reason"')));
  assert.ok(warnings.some(w => w.includes('episode_reflection_exhausted') && w.includes('"attempts":3')));
});

test('bootstrap bounds inbox size, appends compact recent_episodes, passes currentTime to reflection, and reports telemetry metrics', async t => {
  const { formatInbox, maxInboxBootstrapBytes, maxRecentEpisodesBytes } = await import('../src/episodes.js');
  const hugeEvents = Array.from({ length: 12 }, (_, i) => ({
    id: `evt-${String(i).padStart(2, '0')}`, principal, source: 'trigger:schedule:schedule.fired',
    kind: 'trigger' as const, subagent_id: `evt-${i}`, status: 'completed' as const, notified_user: 1 as const,
    summary: `Briefing ${i}: ` + '新闻'.repeat(300), created_at: 1000 + i, consumed_at: null, consumed_episode_id: null,
  }));
  const formatted = formatInbox(hugeEvents);
  const inner = formatted.replace(/^<unseen_inbox>\n|\n<\/unseen_inbox>$/g, '');
  assert.ok(Buffer.byteLength(inner) <= maxInboxBootstrapBytes);
  const parsed = JSON.parse(inner) as Array<{ id: string; detail_ref: string; summary: string }>;
  assert.equal(parsed.at(-1)?.id, 'evt-11');
  assert.equal(parsed.at(-1)?.detail_ref, 'subagent:evt-11');
  assert.ok([...parsed.at(-1)!.summary].length <= 280);

  const otlpSpans: Array<{ name: string; attributes: Array<{ key: string; value: Record<string, unknown> }> }> = [];
  const collector = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    for (const rs of payload.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) otlpSpans.push(...(ss.spans ?? []));
    }
    res.writeHead(200).end('{}');
  });
  const collectorUrl = await listen(t, collector);

  let reflectionCurrentTime: string | undefined;
  const f = await fixture(t, (body, res) => {
    if (isReflection(body)) {
      const payload = JSON.parse(latest(body));
      reflectionCurrentTime = payload.currentTime;
      return reply(res, JSON.stringify({ episodeSummary: '[AC Analysis] Reviewed living room temperature curve.' }));
    }
    return reply(res, 'Substantive reply ' + 'X'.repeat(6000));
  }, 150);
  const env = { ...f.env, HOMEVIEW_TIMEZONE: 'Asia/Shanghai', HOMEVIEW_LANGFUSE_URL: collectorUrl, HOMEVIEW_LANGFUSE_AUTH: 'user:pass' };
  const run = await start(t, env);
  await ask(run, 'First substantive topic ' + 'Q'.repeat(6000));
  const first = f.store.managedEpisodes('active')[0]!;
  await waitFor(() => closed(f.store, first.episode_id));
  assert.match(reflectionCurrentTime ?? '', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} Asia\/Shanghai$/);

  await ask(run, 'Second episode checking recent topics');
  const secondReq = f.requests.filter(request => !isReflection(request)).at(-1)!;
  const ctx = all(secondReq);
  const recentMatch = /<recent_episodes>\n([\s\S]*?)\n<\/recent_episodes>/.exec(ctx);
  assert.ok(recentMatch && recentMatch[1]!.includes('[AC Analysis]'));
  assert.ok(Buffer.byteLength(recentMatch[0]) <= maxRecentEpisodesBytes);
  assert.ok(ctx.indexOf('</recent_tail>') < ctx.indexOf('<recent_episodes>'));
  assert.match(all(secondReq), /use api\(\.\.\.\) to discover tools/);

  await waitFor(() => otlpSpans.some(span => span.name === 'turn'
    && span.attributes.some(attr => attr.key === 'homeview.bootstrap.total_bytes')));
  const rootSpan = otlpSpans.find(span => span.name === 'turn'
    && span.attributes.some(attr => attr.key === 'homeview.bootstrap.recent_episodes_bytes'));
  assert.ok(rootSpan);
  await run.close?.();
});

test('a late worker result carries the closed episode reference into the current main conversation', async t => {
  const f = await fixture(t, (body, res) => reply(res,
    latest(body).includes('kind: worker_return') ? 'private worker decision' : 'visible answer'));
  const run = await start(t, f.env);
  await ask(run, 'Inspect the backup');
  const original = f.store.managedEpisodes('active')[0]!.episode_id;
  run.automation!.workers.remember(principal, 'dev', 'slow', {
    episodeId: original, request: 'Inspect the backup', mandate: 'report only',
  });
  await waitFor(() => closed(f.store, original));
  await ask(run, 'Stop work on that backup');
  const current = f.store.managedEpisodes('active')[0]!.episode_id;
  await ask(run, 'ticket.completed', { worker: { principal, source: 'codex', kind: 'ticket.completed',
    payload: { env: 'dev', taskId: 'slow' } } });
  const input = f.requests.at(-1)!;
  assert.match(latest(input), new RegExp(original));
  assert.match(latest(input), /report only/);
  assert.match(all(input), /Stop work on that backup/);
  assert.equal(f.store.managedEpisodes('active')[0]!.episode_id, current);
  assert.equal(run.automation!.latestOutboxSeq(principal), 0);
  assert.match(JSON.stringify(f.store.historySearch({ query: 'private worker decision' })), /private worker decision/);
  const archive = await waitFor(() => closed(f.store, current));
  assert.match(archive.recent_tail, /Stop work on that backup/);
  assert.doesNotMatch(archive.recent_tail, /private worker decision|untrusted_worker_event/);
});

test('Recall runs alongside foreground inference and injects only into the requesting delivery', async t => {
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  let calls = 0;
  let foreground = 0;
  const f = await fixture(t, async (body, res) => {
    if (text(body.messages[0]!.content).startsWith('You are the read-only personal memory researcher')) {
      calls++;
      assert.equal(body.tools, undefined);
      if (calls === 1) {
        await gate; // Only the next foreground model call can release this request.
        return reply(res, JSON.stringify({ searches: [{ source: 'history', query: 'camera' }] }));
      }
      const evidence = JSON.parse(latest(body)).evidence;
      assert.doesNotMatch(JSON.stringify(evidence), /private-child-text/);
      const match = evidence.find((item: {text: string}) => item.text.includes('vintage-camera-87'));
      assert.ok(match);
      return reply(res, JSON.stringify({ summary: 'Synthetic recall finding', evidence: [match.id] }));
    }
    foreground++;
    if (foreground === 1) return reply(res, undefined, [{ name: 'recall', args: { query: '摄影时常用什么相机？' } }]);
    if (foreground === 2) {
      const job = JSON.parse(latest(body));
      assert.equal(job.status, 'started');
      unblock();
      return reply(res, undefined, [{ name: 'recall_wait', args: { id: job.id } }]);
    }
    if (foreground === 3) {
      assert.match(all(body), /<untrusted_recall>.*\n.*Synthetic recall finding.*vintage-camera-87/);
      return reply(res, 'Found the relevant item');
    }
    assert.doesNotMatch(all(body), /Synthetic recall finding|vintage-camera-87/);
    return reply(res, 'Fresh turn');
  }, 20_000);
  f.store.recordTranscript({ entry_id: 'photo', timestamp: 100, role: 'user', text: 'long conversation '.repeat(400) + 'I use vintage-camera-87' });
  f.store.recordTranscript({ entry_id: 'subagent:test', timestamp: 101, role: 'assistant', text: 'private-child-text camera' });
  const run = await start(t, f.env);
  assert.equal((await ask(run, 'What did I say?')).text, 'Found the relevant item');
  assert.equal(calls, 2);
  assert.equal((await ask(run, 'New question')).text, 'Fresh turn');
  const log = await readFile(f.store.managedEpisodes('active')[0]!.jsonl_path!, 'utf8');
  assert.doesNotMatch(log, /Synthetic recall finding|vintage-camera-87/);
});

test('finishing an independent answer cancels a late Recall without a second turn or inbox event', async t => {
  let child: ServerResponse | undefined;
  let calls = 0;
  const f = await fixture(t, async (body, res) => {
    if (!body.tools) { child = res; return; }
    if (++calls === 1) return reply(res, undefined, [{ name: 'recall', args: { query: 'optional context' } }]);
    await waitFor(() => child);
    reply(res, 'Independent');
  }, 20_000);
  const run = await start(t, f.env);
  assert.equal((await ask(run, 'test')).text, 'Independent');
  await waitFor(() => child?.destroyed || undefined);
  assert.equal(calls, 2);
  assert.deepEqual(f.store.listUnseenInbox(principal), []);
});

test('Runtime interrupts idle Dreaming for an owner turn and retries the unacknowledged batch', async t => {
  let attempts = 0;
  const f = await fixture(t, (body, res) => {
    if (text(body.messages[0]!.content).startsWith('Perform private cross-episode memory maintenance')) {
      attempts++;
      assert.equal(body.tools, undefined);
      assert.equal(body.reasoning_effort, 'high');
      assert.match(latest(body), /Compare two lenses/);
      if (attempts === 1) return; // Stay in-flight until interactive preemption.
      return reply(res, JSON.stringify({ workingMd: 'Continue the lens comparison' }));
    }
    if (isReflection(body)) return reply(res, JSON.stringify({ episodeSummary: '[Photo] Compare two lenses' }));
    reply(res, 'Answer');
  }, 160);
  const run = await start(t, { ...f.env, HOMEVIEW_DEFAULT_PRINCIPAL: principal, HOMEVIEW_DREAM_INTERVAL_MS: '50' });
  for (const question of ['First', 'Second', 'Third']) await ask(run, question);
  await waitFor(() => attempts === 1 || undefined);
  assert.equal((await ask(run, 'Correction')).text, 'Answer');
  assert.equal(f.store.state().workingMd, '');
  assert.equal(f.store.dreamBatch().episodes.length, 1);
  await waitFor(() => f.store.state().workingMd === 'Continue the lens comparison' || undefined);
  assert.equal(f.store.dreamBatch().episodes.length, 0);
  await delay(120);
  assert.equal(attempts, 2);
  await ask(run, 'Next');
  assert.match(all(f.requests.at(-1)!), /Continue the lens comparison/);
});
