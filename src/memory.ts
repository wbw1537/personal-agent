import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeFile, privateMemoryDirectory, readPrivateDocument } from './private-storage.js';
import { memoryBullet, memoryBytes, memorySections, renderMemory, StateDocuments, StateInputError,
  transaction, utcMonth, workingBytes, type ReflectionChanges, type ReflectionState } from './state-documents.js';

export type Transcript = {
  entry_id: string; episode_id?: string | null; timestamp: number; role: 'user' | 'assistant'; text: string;
};

export type Episode = {
  episode_id: string; principal: string; started_at: number; closed_at: number | null;
  status: string; summary: string; turn_count: number; updated_at: number;
  token_estimate: number; wrote_state: number; recent_tail: string; jsonl_path: string | null; managed: number;
};

export type HistoryMatch = { episode_id: string | null; episode: Episode | null; transcripts: Transcript[] };
export type HistoryScope = 'main' | 'conversation' | 'isolated';

const conversationFilter = "entry_id NOT LIKE 'subagent:%'";
const dreamBatchLimit = 6;
type DreamCheckpoint = { generation: number; reviewedAt: number | null; pending: string | null };
type DreamSummary = { sequence: number; episode_id: string; closed_at: number; summary: string };
export type DreamBatch = DreamCheckpoint & {
  state: ReflectionState;
  episodes: Array<DreamSummary & { recentUserExcerpts: string[] }>;
};

export type InboxEvent = {
  id: string; principal: string; source: string; kind: 'trigger' | 'subagent'; subagent_id: string;
  status: 'completed' | 'failed'; notified_user: 0 | 1; summary: string; created_at: number;
  consumed_at: number | null; consumed_episode_id: string | null;
};

type LegacyMemory = {
  category: string; key: string; content: string; updated_at: number; expires_at: number | null;
};

const migrationName = 'four_quadrant_storage_v1';
const inline = (text: string) => text.replace(/[\s\u0000]+/g, ' ').trim();

function hasTable(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function setupSearchIndex(db: DatabaseSync, table: 'episodes' | 'transcripts', column: 'summary' | 'text') {
  const index = table + '_fts';
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(index)?.sql;
  const rebuild = typeof schema !== 'string' || !/tokenize\s*=\s*['"]?trigram\b/i.test(schema);
  if (rebuild && schema) db.exec(`DROP TABLE ${index}`);
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(${column}, content='${table}', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS ${index}_insert AFTER INSERT ON ${table} BEGIN
      INSERT INTO ${index}(rowid, ${column}) VALUES (new.rowid, new.${column});
    END;
    CREATE TRIGGER IF NOT EXISTS ${index}_update AFTER UPDATE OF ${column} ON ${table} BEGIN
      INSERT INTO ${index}(${index}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column});
      INSERT INTO ${index}(rowid, ${column}) VALUES (new.rowid, new.${column});
    END;
    CREATE TRIGGER IF NOT EXISTS ${index}_delete AFTER DELETE ON ${table} BEGIN
      INSERT INTO ${index}(${index}, rowid, ${column}) VALUES ('delete', old.rowid, old.${column});
    END;
  `);
  if (rebuild) db.exec(`INSERT INTO ${index}(${index}) VALUES ('rebuild')`);
}

function setupSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS doc_revisions (
      id INTEGER PRIMARY KEY, principal TEXT NOT NULL, doc_name TEXT NOT NULL,
      content TEXT NOT NULL, bytes INTEGER NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doc_revisions_recent ON doc_revisions (principal, doc_name, id DESC);
    CREATE TABLE IF NOT EXISTS doc_pending (
      doc_name TEXT PRIMARY KEY CHECK (doc_name IN ('MEMORY.md', 'WORKING.md')), content TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS episodes (
      episode_id TEXT PRIMARY KEY, principal TEXT NOT NULL, started_at INTEGER NOT NULL,
      closed_at INTEGER, status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
      turn_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS transcripts (
      entry_id TEXT PRIMARY KEY, principal TEXT NOT NULL, timestamp INTEGER NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL, episode_id TEXT
    );
    CREATE TABLE IF NOT EXISTS inbox_events (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
      subagent_id TEXT, status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
      notified_user INTEGER NOT NULL CHECK (notified_user IN (0, 1)), summary TEXT NOT NULL,
      created_at INTEGER NOT NULL, consumed_at INTEGER, consumed_episode_id TEXT,
      CHECK (kind='subagent' OR (kind='trigger' AND (notified_user=1 OR status='failed')))
    );
    CREATE INDEX IF NOT EXISTS episodes_recent ON episodes (principal, updated_at DESC);
    CREATE INDEX IF NOT EXISTS inbox_unseen ON inbox_events (principal, created_at, id) WHERE consumed_at IS NULL;
  `);
  const inboxSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='inbox_events'").get() as { sql?: string } | undefined)?.sql ?? '';
  if (inboxSql.includes("kind='trigger' AND notified_user=1")) {
    db.exec(`
      CREATE TABLE inbox_events_migrated (
        id TEXT PRIMARY KEY, principal TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
        subagent_id TEXT, status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
        notified_user INTEGER NOT NULL CHECK (notified_user IN (0, 1)), summary TEXT NOT NULL,
        created_at INTEGER NOT NULL, consumed_at INTEGER, consumed_episode_id TEXT,
        CHECK (kind='subagent' OR (kind='trigger' AND (notified_user=1 OR status='failed')))
      );
      INSERT INTO inbox_events_migrated SELECT * FROM inbox_events;
      DROP TABLE inbox_events;
      ALTER TABLE inbox_events_migrated RENAME TO inbox_events;
      CREATE INDEX IF NOT EXISTS inbox_unseen ON inbox_events (principal, created_at, id) WHERE consumed_at IS NULL;
    `);
  }
  const columns = db.prepare('PRAGMA table_info(transcripts)').all();
  if (!columns.some(column => column.name === 'episode_id')) db.exec('ALTER TABLE transcripts ADD COLUMN episode_id TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS transcripts_episode ON transcripts (principal, episode_id, timestamp)');
  const episodeColumns = new Set(db.prepare('PRAGMA table_info(episodes)').all().map(column => column.name));
  for (const [name, definition] of Object.entries({
    token_estimate: 'INTEGER NOT NULL DEFAULT 0', wrote_state: 'INTEGER NOT NULL DEFAULT 0',
    recent_tail: "TEXT NOT NULL DEFAULT ''", jsonl_path: 'TEXT', managed: 'INTEGER NOT NULL DEFAULT 0',
  })) {
    if (!episodeColumns.has(name)) db.exec(`ALTER TABLE episodes ADD COLUMN ${name} ${definition}`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS episodes_active_managed ON episodes (principal)
    WHERE managed=1 AND status IN ('open', 'reflecting')`);
  // Enqueue on close or correction, even if the timestamps tie or the clock moves backwards.
  // Seed only recent summaries on upgrade. Older material stays available through history_search.
  const seedDreams = !hasTable(db, 'dream_queue');
  db.exec(`
    CREATE TABLE IF NOT EXISTS dream_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, episode_id TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS dream_checkpoint (
      principal TEXT PRIMARY KEY, generation INTEGER NOT NULL, reviewedAt INTEGER, pending TEXT
    );
    CREATE TRIGGER IF NOT EXISTS dream_summary AFTER UPDATE OF status, summary ON episodes
      WHEN new.status='closed' AND (old.status<>'closed' OR old.summary<>new.summary)
        AND new.episode_id NOT GLOB 'legacy-memory-*' BEGIN
        DELETE FROM dream_queue WHERE episode_id=new.episode_id;
        INSERT INTO dream_queue(episode_id) SELECT new.episode_id WHERE trim(new.summary)<>'';
      END;
  `);
  if (seedDreams) db.prepare(`INSERT INTO dream_queue(episode_id)
    SELECT episode_id FROM (SELECT episode_id, closed_at FROM episodes WHERE status='closed'
      AND episode_id NOT GLOB 'legacy-memory-*' AND trim(summary)<>'' ORDER BY closed_at DESC, rowid DESC LIMIT ?)
    ORDER BY closed_at`).run(dreamBatchLimit);
  if (hasTable(db, 'transcript_fts')) {
    db.exec(`
      DROP TRIGGER IF EXISTS transcripts_insert;
      DROP TRIGGER IF EXISTS transcripts_update;
      DROP TRIGGER IF EXISTS transcripts_delete;
      DROP TABLE transcript_fts;
    `);
  }
  setupSearchIndex(db, 'episodes', 'summary');
  setupSearchIndex(db, 'transcripts', 'text');
}

function matchScore(terms: string[], index: 'episodes_fts' | 'transcripts_fts', column: 'summary' | 'text') {
  const args: string[] = [];
  const score = terms.map(term => {
    if ([...term].length >= 3) {
      args.push('"' + term.replaceAll('"', '""') + '"');
      return `CASE WHEN rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?) THEN 1 ELSE 0 END`;
    }
    args.push('%' + term.replace(/[\\%_]/g, '\\$&') + '%');
    return `CASE WHEN ${column} LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END`;
  }).join(' + ');
  return { score, args };
}

function episodePage(db: DatabaseSync, principal: string, limit: number, before: string | null, legacy = false) {
  const fields = legacy ? 'NULL AS jsonl_path, 0 AS managed' : 'jsonl_path, managed';
  return db.prepare(`
    SELECT episode_id, started_at, closed_at, status, summary, turn_count, ${fields} FROM episodes
    WHERE principal=? AND episode_id NOT GLOB 'legacy-memory-*'
      AND (? IS NULL OR (started_at, rowid) <
        (SELECT started_at, rowid FROM episodes WHERE principal=? AND episode_id=?))
    ORDER BY started_at DESC, rowid DESC LIMIT ?
  `).all(principal, before, principal, before, limit) as Pick<Episode,
    'episode_id' | 'started_at' | 'closed_at' | 'status' | 'summary' | 'turn_count' | 'jsonl_path' | 'managed'>[];
}

function episodeTranscripts(db: DatabaseSync, principal: string, id: string, limit: number) {
  const rows = db.prepare(`SELECT entry_id, episode_id, timestamp, role, text FROM transcripts
    WHERE principal=? AND episode_id=? ORDER BY timestamp DESC, rowid DESC LIMIT ?`)
    .all(principal, id, limit) as Transcript[];
  return rows.reverse();
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  readonly documents: StateDocuments;

  constructor(readonly principal: string, directory?: string, now = Date.now()) {
    // The original v1 session alphabet permits a leading hyphen.
    if (!/^(?:[a-z0-9][a-z0-9_-]{0,79}|[a-z0-9-]{1,80})$/.test(principal)) throw new Error('Invalid memory principal');
    const path = directory ? join(directory, principal + '.sqlite3') : ':memory:';
    if (directory) initializeFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      this.documents = new StateDocuments(this.db, principal, directory);
      transaction(this.db, () => setupSchema(this.db));
      transaction(this.db, () => this.migrateLegacy(directory, now));
      transaction(this.db, () => this.documents.applyPending());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateLegacy(directory: string | undefined, now: number) {
    if (this.db.prepare('SELECT 1 FROM schema_meta WHERE key=?').get(migrationName)) return;
    const memoryExists = this.documents.read('MEMORY.md') !== undefined;
    const workingExists = this.documents.read('WORKING.md') !== undefined;
    const rows = hasTable(this.db, 'memories') ? this.db.prepare(`
      SELECT category, key, content, updated_at, expires_at FROM memories WHERE principal=? AND deleted_at IS NULL
        AND (expires_at IS NULL OR expires_at>?) ORDER BY updated_at DESC, id
    `).all(this.principal, now) as LegacyMemory[] : [];
    const profile = directory
      ? readPrivateDocument(join(directory, this.principal + '.profile.md'), 1_048_576, true) ?? ''
      : '';

    const sections: string[][] = memorySections.map(() => []);
    const pending: LegacyMemory[] = [];
    function addMemory(section: number, text: string, row: LegacyMemory) {
      if (memoryExists || !text) {
        pending.push(row);
        return;
      }
      const bullets = sections[section]!;
      bullets.push(memoryBullet(text, utcMonth(row.updated_at)));
      if (Buffer.byteLength(renderMemory(sections)) > memoryBytes) {
        bullets.pop();
        pending.push(row);
      }
    }

    let section = 0;
    for (const line of profile.split(/\r?\n/)) {
      const body = inline(line);
      if (!body) continue;
      if (body.startsWith('## ')) {
        section = memorySections.findIndex(name => body.slice(3).toLowerCase() === name.toLowerCase());
        continue;
      }
      const row = { key: 'legacy profile', category: 'profile', content: line, updated_at: now, expires_at: null };
      if (section === -1) pending.push(row);
      else addMemory(section, body, row);
    }

    const commitments: LegacyMemory[] = [];
    for (const row of rows) {
      if (row.category === 'profile' || row.category === 'preference') {
        addMemory(row.category === 'profile' ? 0 : 1, inline(row.content), row);
      } else if (row.category === 'commitment' && !workingExists) commitments.push(row);
      else pending.push(row);
    }
    if (!memoryExists) this.documents.stage('MEMORY.md', renderMemory(sections), migrationName, now);

    const work: string[] = [];
    const commitmentBytes = commitments.reduce((total, row) => total + Buffer.byteLength(inline(row.content)) + 3, 0);
    const commitmentBudget = pending.length || commitmentBytes > workingBytes ? workingBytes - 512 : workingBytes;
    let workBytes = 0;
    for (const row of commitments) {
      const line = '- ' + inline(row.content) + '\n';
      // Reserve space for the archive link when any legacy entries need follow-up.
      if (workBytes + Buffer.byteLength(line) <= commitmentBudget) {
        work.push(line);
        workBytes += Buffer.byteLength(line);
      } else pending.push(row);
    }
    if (pending.length) {
      const episodeId = this.legacyMigrationEpisodeId;
      const summary = `Legacy memory migration needs review. ${pending.length} entries are preserved. Reconcile objective facts, device notes and episodes with knowledge-service. Review overflow profile and commitments for the appropriate state document.`;
      this.ensureEpisode(episodeId, now);
      this.finishEpisode(episodeId, summary, now);
      for (const [index, row] of pending.entries()) {
        const expiry = row.expires_at === null ? '' : '\nLegacy expires_at (Unix ms): ' + row.expires_at;
        this.recordTranscript({
          entry_id: `${episodeId}:${index}`, episode_id: episodeId, timestamp: row.updated_at,
          role: 'assistant', text: `[${row.category}] ${row.key}\n${row.content}${expiry}`,
        });
      }
      work.push(`\n${summary}\nUse history_search with episode_id "${episodeId}" to review the records.\n`);
    }
    if (!workingExists) this.documents.stage('WORKING.md', work.join('').trim(), migrationName, now);
    this.db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run(migrationName, String(now));
  }

  get legacyMigrationEpisodeId() { return 'legacy-memory-' + this.principal; }

  state() { return this.documents.snapshot(); }

  ensureEpisode(episodeId: string, startedAt = Date.now()) {
    this.db.prepare(`
      INSERT OR IGNORE INTO episodes (episode_id, principal, started_at, status, updated_at)
      VALUES (?, ?, ?, 'open', ?)
    `).run(episodeId, this.principal, startedAt, startedAt);
  }

  updateEpisodeSummary(episodeId: string, summary: string, now = Date.now()) {
    this.db.prepare('UPDATE episodes SET summary=?, updated_at=? WHERE principal=? AND episode_id=?')
      .run(summary, now, this.principal, episodeId);
  }

  finishEpisode(episodeId: string, summary: string, closedAt = Date.now()) {
    this.db.prepare(`
      UPDATE episodes SET summary=?, status='closed', closed_at=?, updated_at=? WHERE principal=? AND episode_id=?
    `).run(summary, closedAt, closedAt, this.principal, episodeId);
  }

  episode(episodeId: string) {
    return this.db.prepare('SELECT * FROM episodes WHERE principal=? AND episode_id=?')
      .get(this.principal, episodeId) as Episode | undefined;
  }

  startManagedEpisode(id: string, path: string | undefined, now = Date.now()) {
    this.db.prepare(`INSERT INTO episodes (episode_id, principal, started_at, status, updated_at, jsonl_path, managed)
      VALUES (?, ?, ?, 'open', ?, ?, 1)`).run(id, this.principal, now, now, path ?? null);
  }

  managedEpisodes(status: 'active' | 'closing' | 'closed', limit = 1): Episode[] {
    const condition = status === 'active' ? "status IN ('open', 'reflecting')" : 'status=?';
    const filter = status === 'active' ? [] : [status];
    return this.db.prepare(`SELECT * FROM episodes WHERE principal=? AND managed=1 AND ${condition}
      ORDER BY started_at DESC, rowid DESC LIMIT ?`).all(this.principal, ...filter, limit) as Episode[];
  }

  setEpisodeStatus(id: string, status: 'open' | 'reflecting' | 'closing', tail?: string) {
    this.db.prepare(`UPDATE episodes SET status=?, recent_tail=COALESCE(?, recent_tail)
      WHERE principal=? AND episode_id=? AND status<>'closed'`).run(status, tail ?? null, this.principal, id);
  }

  updateEpisodeActivity(id: string, options: { tokens?: number; wroteState?: boolean; settledAt?: number }) {
    this.db.prepare(`UPDATE episodes SET token_estimate=token_estimate+?, wrote_state=MAX(wrote_state, ?),
      updated_at=MAX(updated_at, ?) WHERE principal=? AND episode_id=? AND status='open'`)
      .run(options.tokens ?? 0, Number(options.wroteState ?? false), options.settledAt ?? 0, this.principal, id);
  }

  recentEpisodeTranscripts(id: string, limit: number): Transcript[] {
    return episodeTranscripts(this.db, this.principal, id, limit);
  }

  recentEpisodes(limit: number, before: string | null) {
    return episodePage(this.db, this.principal, limit, before);
  }

  recentClosedEpisodeSummaries(limit = 5): Array<Pick<Episode, 'episode_id' | 'closed_at' | 'updated_at' | 'summary'>> {
    return this.db.prepare(`
      SELECT episode_id, closed_at, updated_at, summary FROM episodes
      WHERE principal=? AND status='closed' AND episode_id NOT GLOB 'legacy-memory-*' AND trim(summary)<>''
      ORDER BY COALESCE(closed_at, updated_at) DESC, rowid DESC LIMIT ?
    `).all(this.principal, Math.max(1, Math.min(20, limit))) as Array<Pick<Episode, 'episode_id' | 'closed_at' | 'updated_at' | 'summary'>>;
  }

  dreamBatch(): DreamBatch {
    const state = this.documents.reflectionSnapshot();
    const checkpoint = this.db.prepare('SELECT generation, reviewedAt, pending FROM dream_checkpoint WHERE principal=?')
      .get(this.principal) as DreamCheckpoint | undefined;
    const summaries = this.db.prepare(`SELECT sequence, episode_id, closed_at, substr(summary,1,4000) AS summary
      FROM dream_queue JOIN episodes USING (episode_id) WHERE principal=? ORDER BY sequence LIMIT ?`)
      .all(this.principal, dreamBatchLimit) as DreamSummary[];
    const excerpts = this.db.prepare(`SELECT substr(text,1,800) AS text FROM transcripts
      WHERE principal=? AND episode_id=? AND role='user' ORDER BY timestamp DESC, rowid DESC LIMIT 3`);
    const episodes = summaries.map(summary => ({
      ...summary, recentUserExcerpts: excerpts.all(this.principal, summary.episode_id).reverse().map(row => String(row.text)),
    }));
    return { generation: 0, reviewedAt: null, pending: null, ...checkpoint, state, episodes };
  }

  // Before an external write, persist its receipt and the dependent local proposal.
  // After verification, acknowledge only the selected summaries alongside the document journal.
  checkpointDream(batch: DreamBatch, next: { pending: string } | { memoryMd: string; workingMd: string }, now: number) {
    const saved = transaction(this.db, () => {
      this.documents.applyPending();
      if (!this.documents.matchesSnapshot(batch.state)) return false;
      const current = this.db.prepare('SELECT generation FROM dream_checkpoint WHERE principal=?').get(this.principal);
      if ((current?.generation ?? 0) !== batch.generation) return false;
      const queued = this.db.prepare('SELECT 1 FROM dream_queue WHERE sequence=?');
      if (batch.episodes.some(item => !queued.get(item.sequence))) return false;
      const preparing = 'pending' in next;
      if (!preparing) {
        this.documents.stage('MEMORY.md', next.memoryMd, 'dreaming', now);
        this.documents.stage('WORKING.md', next.workingMd, 'dreaming', now);
        const ack = this.db.prepare('DELETE FROM dream_queue WHERE sequence=?');
        for (const item of batch.episodes) ack.run(item.sequence);
      }
      this.db.prepare('INSERT OR REPLACE INTO dream_checkpoint (principal, generation, reviewedAt, pending) VALUES (?,?,?,?)')
        .run(this.principal, batch.generation + 1, preparing ? batch.reviewedAt : now, preparing ? next.pending : null);
      return true;
    });
    if (saved && !('pending' in next)) transaction(this.db, () => this.documents.applyPending());
    return saved;
  }

  commitEpisode(id: string, summary: string, tail: string, expectedStatus: 'open' | 'reflecting' | 'closing',
    proposal?: { state: ReflectionState; changes: ReflectionChanges }, now = Date.now()) {
    const closed = transaction(this.db, () => {
      const result = this.db.prepare(`UPDATE episodes SET status='closed', summary=?, recent_tail=?, closed_at=?, updated_at=?
        WHERE principal=? AND episode_id=? AND status=?`).run(summary, tail, now, now, this.principal, id, expectedStatus);
      if (result.changes && proposal) {
        this.documents.applyPending();
        this.documents.stageReflection(proposal.state, proposal.changes, now);
      }
      return Boolean(result.changes);
    });
    if (closed && proposal) transaction(this.db, () => this.documents.applyPending());
    return closed;
  }

  recordTranscript(entry: Transcript, tokenEstimate = Math.ceil(entry.text.length / 4)) {
    if (!entry.text.trim()) return;
    const insert = () => {
      const outcome = this.db.prepare(`
        INSERT OR IGNORE INTO transcripts (entry_id, principal, timestamp, role, text, episode_id) VALUES (?, ?, ?, ?, ?, ?)
      `).run(entry.entry_id, this.principal, entry.timestamp, entry.role, entry.text, entry.episode_id ?? null);
      if (entry.episode_id && outcome.changes) this.db.prepare(`
        UPDATE episodes SET updated_at=MAX(updated_at, ?), turn_count=turn_count+?, token_estimate=token_estimate+?
        WHERE principal=? AND episode_id=?
      `).run(entry.timestamp, entry.role === 'user' ? 1 : 0, tokenEstimate, this.principal, entry.episode_id);
    };
    if (this.db.isTransaction) insert();
    else transaction(this.db, insert);
  }

  // Foreground Recall only. Rank the three pools independently so an
  // arbitrary number of summaries or assistant suggestions cannot hide a user.
  recallCandidates(terms: string[], from = -8640000000000000, to = 8640000000000000) {
    if (!terms.length || terms.length > 8 || from >= to) throw new StateInputError('Invalid recall search.');
    const summary = matchScore(terms, 'episodes_fts', 'summary');
    const text = matchScore(terms, 'transcripts_fts', 'text');
    type Hit = { episode_id: string | null; entry_id: string | null; role: 'summary' | Transcript['role'];
      timestamp: number; score: number; text: string };
    const summaries = this.db.prepare(`
      SELECT episode_id, NULL entry_id, 'summary' role, COALESCE(closed_at, started_at) AS timestamp,
        summary AS text, ${summary.score} AS score
      FROM episodes WHERE principal=? AND timestamp>=? AND timestamp<? AND score>0
      ORDER BY score DESC, timestamp DESC, rowid DESC LIMIT 9
    `).all(...summary.args, this.principal, from, to) as Hit[];
    const messages = this.db.prepare(`
      WITH matches AS (
        SELECT rowid, role, episode_id, entry_id, timestamp, ${text.score} AS score
        FROM transcripts WHERE principal=? AND ${conversationFilter} AND timestamp>=? AND timestamp<?
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY role, COALESCE(episode_id,entry_id)
          ORDER BY score DESC, timestamp DESC, rowid DESC) AS position
        FROM matches WHERE score>0
      ), pools AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY role ORDER BY position, score DESC, timestamp DESC, rowid DESC) AS n
        FROM ranked
      )
      SELECT p.episode_id, p.entry_id, p.role, p.timestamp, p.score, t.text
      FROM pools p JOIN transcripts t ON t.rowid=p.rowid WHERE n<=9 ORDER BY n, p.role DESC
    `).all(...text.args, this.principal, from, to) as Hit[];

    const users = messages.filter(m => m.role === 'user');
    const assistants = messages.filter(m => m.role === 'assistant');
    const pools = [users, summaries, assistants];
    // Reserve room for distinct episodes, then backfill with further matches.
    const all = pools.flat().sort((a, b) => b.score - a.score ||
      Number(b.role === 'user') - Number(a.role === 'user') || b.timestamp - a.timestamp);
    // A summary can match more aliases than the original correction.
    // Keep at least one direct user hit near the front even in that case.
    const direct = all.findIndex(hit => hit.role === 'user');
    if (direct > 1) all.splice(1, 0, ...all.splice(direct, 1));
    const counts = new Map<string, number>();
    const primary: Hit[] = [], extra: Hit[] = [];
    for (const hit of all) {
      const key = hit.episode_id ?? hit.entry_id!;
      const count = counts.get(key) ?? 0;
      counts.set(key, count + 1);
      (count < 2 ? primary : extra).push(hit);
    }
    return { hits: [...primary, ...extra].slice(0, 8), truncated: all.length > 8 };
  }

  // Never look up an anchor or its neighbours outside the requesting principal's conversation.
  recallContext(entry: string) {
    const anchor = this.db.prepare(`SELECT rowid, timestamp, episode_id FROM transcripts
      WHERE principal=? AND entry_id=? AND ${conversationFilter}`).get(this.principal, entry);
    if (!anchor?.episode_id) return [];
    const side = (before: boolean) => {
      const order = before ? 'DESC' : 'ASC';
      return this.db.prepare(`SELECT entry_id, episode_id, role, timestamp, text FROM transcripts
        WHERE principal=? AND episode_id=? AND ${conversationFilter}
          AND (timestamp, rowid) ${before ? '<' : '>'} (?, ?)
        ORDER BY timestamp ${order}, rowid ${order} LIMIT 3`)
        .all(this.principal, anchor.episode_id!, anchor.timestamp!, anchor.rowid!) as Transcript[];
    };
    return [...side(true).reverse(), ...side(false)];
  }

  historySearch(options: { query?: string; episode_id?: string; limit?: number; after?: string } = {},
    access: HistoryScope = 'main'):
    { episodes: HistoryMatch[]; next_after?: string } {
    // This is caller authority, never part of tool input. Filter before FTS ranking and pagination.
    // A parent may have quoted a result in its own answer, recent tail or
    // summary. An isolated child may search user requests only.
    const isolated = access === 'isolated';
    const scope = isolated ? "AND role='user'" : access === 'conversation' ? 'AND ' + conversationFilter : '';
    const visibleEpisode = (episode?: Episode) => !episode ? null : isolated
      ? { ...episode, summary: '', recent_tail: '', jsonl_path: null } : episode;
    const limit = Math.min(20, Math.max(1, options.limit ?? (options.episode_id ? 20 : 8)));
    if (options.episode_id) {
      const episode = visibleEpisode(this.episode(options.episode_id));
      const cursor = options.after ? this.db.prepare(`
        SELECT timestamp, rowid FROM transcripts WHERE principal=? AND episode_id=? AND entry_id=? ${scope}
      `).get(this.principal, options.episode_id, options.after) as { timestamp: number; rowid: number } | undefined : undefined;
      if (options.after && !cursor) throw new StateInputError('Unknown history page cursor.');
      const transcripts = this.db.prepare(`
        SELECT entry_id, episode_id, timestamp, role, text FROM transcripts WHERE principal=? AND episode_id=? ${scope}
        ${cursor ? 'AND (timestamp, rowid) > (?, ?)' : ''}
        ORDER BY timestamp, rowid LIMIT ?
      `).all(this.principal, options.episode_id, ...(cursor ? [cursor.timestamp, cursor.rowid] : []), limit + 1) as Transcript[];
      const hasMore = transcripts.length > limit;
      if (hasMore) transcripts.pop();
      return {
        episodes: episode || transcripts.length ? [{ episode_id: options.episode_id, episode, transcripts }] : [],
        ...(hasMore && { next_after: transcripts.at(-1)!.entry_id }),
      };
    }
    if (options.after) throw new StateInputError('History pagination requires an episode_id.');
    const terms = [...new Set(options.query?.replaceAll('\0', '').split(/\s+/).filter(Boolean))].slice(0, 8);
    const summaryMatch = matchScore(terms, 'episodes_fts', 'summary');
    const rows = isolated && terms.length ? [] : terms.length ? this.db.prepare(`
      WITH ranked AS (SELECT *, ${summaryMatch.score} AS score FROM episodes WHERE principal=?)
      SELECT episode_id, principal, started_at, closed_at, status, summary, turn_count, updated_at,
        token_estimate, wrote_state, recent_tail, jsonl_path, managed
      FROM ranked WHERE score>0 ORDER BY score DESC, updated_at DESC, episode_id LIMIT ?
    `).all(...summaryMatch.args, this.principal, limit) as Episode[] :
      this.db.prepare('SELECT * FROM episodes WHERE principal=? ORDER BY updated_at DESC, episode_id LIMIT ?')
        .all(this.principal, limit) as Episode[];
    const found = new Map<string | null, HistoryMatch>(rows.map(episode =>
      [episode.episode_id, { episode_id: episode.episode_id, episode: visibleEpisode(episode), transcripts: [] }]));
    if (terms.length && found.size < limit) {
      const transcriptMatch = matchScore(terms, 'transcripts_fts', 'text');
      const matches = this.db.prepare(`
        WITH ranked AS (
          SELECT rowid, entry_id, episode_id, timestamp, role, text, ${transcriptMatch.score} AS score
          FROM transcripts WHERE principal=? ${scope}
        ), groups AS (
          SELECT episode_id FROM ranked WHERE score>0 GROUP BY episode_id
          ORDER BY MAX(score) DESC, MAX(timestamp) DESC, MAX(rowid) DESC LIMIT ?
        ), snippets AS (
          SELECT *, ROW_NUMBER() OVER (PARTITION BY episode_id ORDER BY score DESC, timestamp DESC, rowid DESC) AS position
          FROM ranked WHERE score>0 AND EXISTS (SELECT 1 FROM groups WHERE groups.episode_id IS ranked.episode_id)
        )
        SELECT entry_id, episode_id, timestamp, role, text FROM snippets WHERE position<=6
        ORDER BY score DESC, timestamp DESC, rowid DESC
      `).all(...transcriptMatch.args, this.principal, limit) as (Transcript & { episode_id: string | null })[];
      for (const match of matches) {
        const id = match.episode_id;
        let group = found.get(id);
        if (!group && found.size < limit) {
          group = { episode_id: id, episode: id ? visibleEpisode(this.episode(id)) : null, transcripts: [] };
          found.set(id, group);
        }
        group?.transcripts.push(match);
      }
      for (const group of found.values()) group.transcripts.sort((a, b) => a.timestamp - b.timestamp);
    }
    return { episodes: [...found.values()] };
  }

  recordInboxEvent(input: {
    id: string; source: string; isTrigger: boolean; notified: boolean;
    status: InboxEvent['status']; summary: string; createdAt?: number;
    allowUnnotifiedFailure?: boolean;
  }) {
    if (input.isTrigger && !input.notified && !(input.allowUnnotifiedFailure && input.status === 'failed')) return false;
    return Boolean(this.db.prepare(`
      INSERT OR IGNORE INTO inbox_events (id, principal, source, kind, subagent_id, status, notified_user, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.id, this.principal, input.source, input.isTrigger ? 'trigger' : 'subagent',
      input.id, input.status, Number(input.notified), input.summary, input.createdAt ?? Date.now()).changes);
  }

  listUnseenInbox(principal: string, limit = 20): InboxEvent[] {
    if (principal !== this.principal) return [];
    const rows = this.db.prepare(`
      SELECT * FROM inbox_events WHERE principal=? AND consumed_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(principal, limit) as InboxEvent[];
    return rows.reverse();
  }

  markInboxConsumed(principal: string, ids: readonly string[], episodeId: string, now = Date.now(), archiveOlder = false) {
    if (principal !== this.principal || !ids.length) return;
    const update = this.db.prepare(`
      UPDATE inbox_events SET consumed_at=?, consumed_episode_id=? WHERE principal=? AND id=? AND consumed_at IS NULL
    `);
    const findBounds = this.db.prepare(`
      SELECT created_at, id FROM inbox_events WHERE principal=? AND id=?
    `);
    const archive = this.db.prepare(`
      UPDATE inbox_events SET consumed_at=?, consumed_episode_id=?
      WHERE principal=? AND consumed_at IS NULL AND (created_at < ? OR (created_at = ? AND id < ?))
    `);
    transaction(this.db, () => {
      let oldest: { created_at: number; id: string } | undefined;
      if (archiveOlder) {
        for (const id of ids) {
          const row = findBounds.get(principal, id) as { created_at: number; id: string } | undefined;
          if (!row) continue;
          if (!oldest || row.created_at < oldest.created_at || (row.created_at === oldest.created_at && row.id < oldest.id)) {
            oldest = row;
          }
        }
      }
      for (const id of ids) update.run(now, episodeId, principal, id);
      if (oldest) archive.run(now, episodeId, principal, oldest.created_at, oldest.created_at, oldest.id);
    });
  }

  close() { this.db.close(); }
}

export class MemoryManager {
  private readonly stores = new Map<string, MemoryStore>();

  private constructor(readonly directory?: string) {}

  static async open(env: NodeJS.ProcessEnv, sessionDirectory = env.HOMEVIEW_PI_SESSION_DIR) {
    const path = env.HOMEVIEW_MEMORY_DIR || (sessionDirectory && join(sessionDirectory, 'memory'));
    return new MemoryManager(path ? await privateMemoryDirectory(path) : undefined);
  }

  store(principal: string) {
    let store = this.stores.get(principal);
    if (!store) {
      store = new MemoryStore(principal, this.directory);
      this.stores.set(principal, store);
    }
    return store;
  }

  private read<T>(principal: string, query: (db: DatabaseSync) => T, table: 'episodes' | 'transcripts', empty: T) {
    if (!this.directory) return empty;
    const path = join(this.directory, principal + '.sqlite3');
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1) return empty;
    const db = new DatabaseSync(path, { readOnly: true });
    try { return hasTable(db, table) ? query(db) : empty; }
    finally { db.close(); }
  }

  readEpisodePage(principal: string, limit: number, before: string | null) {
    return this.stores.get(principal)?.recentEpisodes(limit, before)
      ?? this.read(principal, db => {
        const columns = new Set(db.prepare('PRAGMA table_info(episodes)').all().map(column => column.name));
        return episodePage(db, principal, limit, before, !columns.has('managed') || !columns.has('jsonl_path'));
      }, 'episodes', []);
  }

  readEpisode(principal: string, id: string) {
    return this.stores.get(principal)?.episode(id)
      ?? this.read(principal, db => db.prepare('SELECT * FROM episodes WHERE principal=? AND episode_id=?')
        .get(principal, id) as Episode | undefined, 'episodes', undefined);
  }

  readEpisodeTranscripts(principal: string, id: string, limit: number) {
    return this.stores.get(principal)?.recentEpisodeTranscripts(id, limit)
      ?? this.read(principal, db => db.prepare('PRAGMA table_info(transcripts)').all().some(column => column.name === 'episode_id')
        ? episodeTranscripts(db, principal, id, limit) : [], 'transcripts', []);
  }

  release(principal: string) {
    if (!this.directory) return;
    this.stores.get(principal)?.close();
    this.stores.delete(principal);
  }

  close() {
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }
}
