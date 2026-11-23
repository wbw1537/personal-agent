import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';

export const memoryCategories = ['profile', 'preference', 'fact', 'commitment', 'device_note', 'episode'] as const;
export type MemoryCategory = typeof memoryCategories[number];
export type MemoryInput = { category: MemoryCategory; key: string; content: string; expires_at?: number; source_entry_id?: string };
type Memory = {
  id: string; category: MemoryCategory; key: string; content: string; confidence: number;
  created_at: number; updated_at: number; expires_at: number | null;
};
type Transcript = { entry_id: string; timestamp: number; role: 'user' | 'assistant'; text: string };

const profileBytes = 2048;

function termMatch(term: string, index: string, columns: readonly string[]) {
  if ([...term].length >= 3) {
    return {
      sql: `rowid IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`,
      values: ['"' + term.replaceAll('"', '""') + '"'],
    };
  }
  const pattern = '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
  return {
    sql: '(' + columns.map(column => `${column} LIKE ? ESCAPE '\\'`).join(' OR ') + ')',
    values: columns.map(() => pattern),
  };
}

async function privateMemoryDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error('Memory directory must be an absolute path');
  await mkdir(path, { mode: 0o700, recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error('Memory directory must have mode 0700 and be owned by the service');
  }
  return path;
}

function initializeFile(path: string) {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1) throw new Error('Invalid memory file');
    if ((info.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

// The backing tables hold canonical records. Triggers keep each external-content index
// consistent with its table even when a write is retried.
function searchIndex(table: 'memories' | 'transcripts', index: string, ...columns: string[]) {
  const names = columns.join(', ');
  const values = (row: string) => columns.map(column => row + '.' + column).join(', ');
  return `
    CREATE VIRTUAL TABLE IF NOT EXISTS ${index} USING fts5(${names}, content='${table}', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS ${table}_insert AFTER INSERT ON ${table} BEGIN
      INSERT INTO ${index}(rowid, ${names}) VALUES (new.rowid, ${values('new')});
    END;
    CREATE TRIGGER IF NOT EXISTS ${table}_update AFTER UPDATE ON ${table} BEGIN
      INSERT INTO ${index}(${index}, rowid, ${names}) VALUES ('delete', old.rowid, ${values('old')});
      INSERT INTO ${index}(rowid, ${names}) VALUES (new.rowid, ${values('new')});
    END;`;
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly profilePath?: string;
  private profile = '';

  constructor(readonly principal: string, directory?: string) {
    // Also accept the original v1 session alphabet, which permits a leading hyphen.
    if (!/^(?:[a-z0-9][a-z0-9_-]{0,79}|[a-z0-9-]{1,80})$/.test(principal)) throw new Error('Invalid memory principal');
    const path = directory ? join(directory, principal + '.sqlite3') : ':memory:';
    if (directory) {
      initializeFile(path);
      this.profilePath = join(directory, principal + '.profile.md');
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id TEXT PRIMARY KEY, principal TEXT NOT NULL, category TEXT NOT NULL,
          key TEXT NOT NULL, content TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1.0,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER,
          source_entry_id TEXT, deleted_at INTEGER, UNIQUE(principal, key)
        );
        CREATE TABLE IF NOT EXISTS transcripts (
          entry_id TEXT PRIMARY KEY, principal TEXT NOT NULL, timestamp INTEGER NOT NULL,
          role TEXT NOT NULL, text TEXT NOT NULL
        );
        ${searchIndex('memories', 'memories_fts', 'key', 'content')}
        ${searchIndex('transcripts', 'transcript_fts', 'text')}
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  upsert(input: MemoryInput) {
    if (!memoryCategories.includes(input.category) || !input.key.trim() || input.key.length > 128
      || !input.content.trim() || input.content.length > 2000
      || (input.expires_at !== undefined && !Number.isSafeInteger(input.expires_at))) {
      throw new Error('Invalid memory');
    }
    const now = Date.now();
    return this.db.prepare(`
      INSERT INTO memories (id, principal, category, key, content, created_at, updated_at, expires_at, source_entry_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (principal, key) DO UPDATE SET category=excluded.category, content=excluded.content,
        updated_at=excluded.updated_at, expires_at=excluded.expires_at, source_entry_id=excluded.source_entry_id, deleted_at=NULL
      RETURNING id, category, key, content, confidence, created_at, updated_at, expires_at
    `).get(randomUUID(), this.principal, input.category, input.key.trim(), input.content.trim(),
      now, now, input.expires_at ?? null, input.source_entry_id ?? null) as Memory;
  }

  hasKey(key: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM memories WHERE principal=? AND key=?').get(this.principal, key));
  }

  recentKeys() {
    return this.db.prepare('SELECT key FROM memories WHERE principal=? ORDER BY updated_at DESC LIMIT 50')
      .all(this.principal).map(row => row.key);
  }

  forget(idOrKey: string) {
    const now = Date.now();
    return this.db.prepare(`
      UPDATE memories SET deleted_at=?, updated_at=? WHERE principal=? AND deleted_at IS NULL
        AND id=(SELECT id FROM memories WHERE principal=? AND (id=? OR key=?) ORDER BY id=? DESC LIMIT 1)
    `).run(now, now, this.principal, this.principal, idOrKey, idOrKey, idOrKey).changes > 0;
  }

  search(query: string, options: { category?: MemoryCategory; include_transcripts?: boolean; limit?: number } = {}) {
    const terms = [...new Set(query.replaceAll('\0', '').split(/\s+/).filter(Boolean))].slice(0, 8);
    if (!terms.length) return { memories: [], transcripts: [] };
    const limit = Math.min(20, Math.max(1, options.limit ?? 8));
    const category = options.category ?? null;
    const memories = this.searchRecords<Memory>(terms, limit, {
      index: 'memories_fts', columns: ['key', 'content'],
      select: 'id, category, key, content, confidence, created_at, updated_at, expires_at',
      from: 'memories WHERE principal=? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?) AND (? IS NULL OR category=?)',
      filter: [this.principal, Date.now(), category, category], order: 'updated_at DESC, id',
    });
    const transcripts = options.include_transcripts && memories.length < limit
      ? this.searchRecords<Transcript>(terms, limit - memories.length, {
        index: 'transcript_fts', columns: ['text'], select: 'entry_id, timestamp, role, text',
        from: 'transcripts WHERE principal=?', filter: [this.principal], order: 'timestamp DESC, rowid DESC',
      }) : [];
    return { memories, transcripts };
  }

  private searchRecords<T>(terms: string[], limit: number, table: {
    index: string; columns: string[]; select: string; from: string; filter: (string | number | null)[]; order: string;
  }) {
    const matches = terms.map(term => termMatch(term, table.index, table.columns));
    const where = matches.map(match => match.sql).join(' AND ');
    const values = matches.flatMap(match => match.values);
    const exact = this.db.prepare(`
      SELECT ${table.select} FROM ${table.from} AND ${where} ORDER BY ${table.order} LIMIT ?
    `).all(...table.filter, ...values, limit) as T[];
    if (terms.length === 1 || exact.length === limit) return exact;

    // Every full match is already in exact. Rank the remaining records by their partial match count.
    const score = matches.map(match => `CASE WHEN ${match.sql} THEN 1 ELSE 0 END`).join(' + ');
    const partial = this.db.prepare(`
      WITH ranked AS (
        SELECT ${table.select}, rowid AS rowid, ${score} AS matched_terms FROM ${table.from}
      )
      SELECT ${table.select} FROM ranked WHERE matched_terms BETWEEN 1 AND ?
      ORDER BY matched_terms DESC, ${table.order} LIMIT ?
    `).all(...values, ...table.filter, terms.length - 1, limit - exact.length) as T[];
    return [...exact, ...partial];
  }

  recordTranscript(entry: Transcript) {
    if (!entry.text.trim()) return;
    this.db.prepare('INSERT OR IGNORE INTO transcripts (entry_id, principal, timestamp, role, text) VALUES (?, ?, ?, ?, ?)')
      .run(entry.entry_id, this.principal, entry.timestamp, entry.role, entry.text);
  }

  getProfile() {
    if (!this.profilePath) return this.profile;
    let fd: number;
    try {
      fd = openSync(this.profilePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > profileBytes) throw new Error('Invalid memory profile');
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  }

  updateProfile(content: string) {
    if (Buffer.byteLength(content, 'utf8') > profileBytes) throw new Error('Profile exceeds 2048 UTF-8 bytes');
    if (!this.profilePath) this.profile = content;
    else {
      const temp = this.profilePath + '.' + randomUUID();
      try {
        writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
        renameSync(temp, this.profilePath);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    return content;
  }

  close() {
    this.db.close();
  }
}

export class MemoryManager {
  private readonly stores = new Map<string, MemoryStore>();

  private constructor(private readonly directory?: string) {}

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

  release(principal: string) {
    // In-memory stores retain long-term records when the live Pi session is evicted.
    if (!this.directory) return;
    this.stores.get(principal)?.close();
    this.stores.delete(principal);
  }

  close() {
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }
}

const category = Type.Union(memoryCategories.map(value => Type.Literal(value)));
const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });
const unavailable = () => ({ ...result({ error: 'Memory operation unavailable' }), isError: true });

export function memoryTools(store: MemoryStore, available: () => boolean = () => true) {
  function perform(operation: () => unknown) {
    if (!available()) return unavailable();
    try { return result(operation()); }
    catch { return unavailable(); }
  }
  return [
    defineTool({
      name: 'memory_search', label: 'Search memory', description: 'Search durable memories and optionally earlier conversation text using literal keywords.',
      parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), category: Type.Optional(category),
        include_transcripts: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) },
      { additionalProperties: false }),
      async execute(_id, { query, ...options }) { return perform(() => store.search(query, options)); },
    }),
    defineTool({
      name: 'memory_upsert', label: 'Save memory', description: 'Save or update a durable memory by stable key. Expiration is Unix epoch milliseconds.',
      parameters: Type.Object({ category, key: Type.String({ minLength: 1, maxLength: 128 }),
        content: Type.String({ minLength: 1, maxLength: 2000 }), expires_at: Type.Optional(Type.Integer()) },
      { additionalProperties: false }),
      async execute(_id, input) { return perform(() => store.upsert(input)); },
    }),
    defineTool({
      name: 'memory_forget', label: 'Forget memory', description: 'Soft-delete the requested memory by ID or exact key.',
      parameters: Type.Object({ id_or_key: Type.String({ minLength: 1, maxLength: 128 }),
        reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
      async execute(_id, { id_or_key }) { return perform(() => ({ forgotten: store.forget(id_or_key) })); },
    }),
    defineTool({
      name: 'memory_profile', label: 'Core profile', description: 'Read or replace the core personal profile (up to 2048 UTF-8 bytes).',
      parameters: Type.Object({ action: Type.Union([Type.Literal('get'), Type.Literal('update')]),
        content: Type.Optional(Type.String({ maxLength: 2048 })) }, { additionalProperties: false }),
      async execute(_id, { action, content }) {
        if (action === 'update' && (content === undefined || Buffer.byteLength(content) > profileBytes)) {
          return { ...result({ error: 'Profile update requires content up to 2048 UTF-8 bytes' }), isError: true };
        }
        return perform(() => ({ content: action === 'get' ? store.getProfile() : store.updateProfile(content!) }));
      },
    }),
  ];
}
