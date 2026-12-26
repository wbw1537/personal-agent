import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { privateDocumentDirectory, readPrivateDocument, writePrivateDocument } from './private-storage.js';

export const memorySections = ['Identity & Profile', 'Communication Preferences', 'Behavioral Guardrails'] as const;
export type MemorySection = typeof memorySections[number];
export const memoryBytes = 6144;
export const workingBytes = 4096;

export function workingStateGuidance(workingMd: string, summary: 'episodeSummary' | 'summary') {
  const used = Buffer.byteLength(workingMd);
  if (used < workingBytes * 0.8) return '';
  return `WORKING.md uses ${used} of ${workingBytes} UTF-8 bytes. Return a complete compacted workingMd targeting 3000 UTF-8 bytes. `
    + `Merge duplicate notes and move resolved detail to ${summary}. `
    + 'Preserve unresolved commitments, constraints, references and next actions even if the target cannot be reached. ';
}

export const consolidationMinRetention = 0.35;
export const stateMessageType = 'homeview_state';
export const episodeBootstrapType = 'episode_bootstrap';

const limits = { 'MEMORY.md': memoryBytes, 'WORKING.md': workingBytes };
export type DocName = keyof typeof limits;
export type MemoryPatch = { section: MemorySection; op: 'add' | 'replace' | 'remove'; match?: string; content?: string };

export type ReflectionChanges = { workingMd?: string; memoryOps?: MemoryPatch[]; consolidatedMemoryMd?: string };
export type ReflectionState = { memoryMd: string; workingMd: string; revision: number };

export class StateInputError extends Error {}

export function memoryBullet(text: string, month: string) {
  const line = text.trim();
  if (/[\r\n\u0000]/.test(line)) throw new StateInputError('A memory operation must contain a single bullet line.');
  const stamped = /^-\s*\[(\d{4}-(?:0[1-9]|1[0-2]))\]\s+(.+)$/.exec(line);
  const content = stamped?.[2]?.trim() ?? line.replace(/^-\s*/, '').trim();
  if (!content) throw new StateInputError('Memory bullet text is required.');
  return '-[' + (stamped?.[1] ?? month) + '] ' + content;
}

export function renderMemory(sections: readonly (readonly string[])[]) {
  return memorySections.map((section, index) => ['## ' + section, ...(sections[index] ?? [])].join('\n')).join('\n\n') + '\n';
}

export const emptyMemory = renderMemory([]);
export const utcMonth = (now: number) => new Date(now).toISOString().slice(0, 7);

function parseMemory(content: string, month: string): string[][] {
  const sections: string[][] = [];
  for (const line of content.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
    if (line === '## ' + memorySections[sections.length] && sections.length < memorySections.length) {
      sections.push([]);
    } else if (line.startsWith('-') && sections.length) {
      sections.at(-1)!.push(memoryBullet(line, month));
    } else throw new StateInputError('MEMORY.md requires the three fixed headings in order and bullet lines.');
  }
  if (sections.length !== memorySections.length) throw new StateInputError('MEMORY.md requires all three fixed headings.');
  return sections;
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class StateDocuments {
  private readonly directory?: string;
  private readonly inMemory = new Map<DocName, string>();

  constructor(private readonly db: DatabaseSync, private readonly principal: string, directory?: string) {
    if (directory) {
      this.directory = join(directory, principal);
      privateDocumentDirectory(this.directory);
    }
  }

  read(name: DocName) {
    return this.directory
      ? readPrivateDocument(join(this.directory, name), limits[name])
      : this.inMemory.get(name);
  }

  snapshot() {
    return transaction(this.db, () => {
      this.applyPending();
      return { memoryMd: this.read('MEMORY.md') ?? emptyMemory, workingMd: this.read('WORKING.md') ?? '' };
    });
  }

  // Called inside the state transaction. A durable journal closes the gap between SQLite and rename.
  stage(name: DocName, content: string, reason: string, now: number) {
    const bytes = Buffer.byteLength(content);
    if (bytes > limits[name]) throw new StateInputError(name + ' exceeds ' + limits[name] + ' UTF-8 bytes.');
    const previous = this.read(name);
    if (previous === content) return;
    if (previous !== undefined) {
      this.db.prepare(`
        INSERT INTO doc_revisions (principal, doc_name, content, bytes, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(this.principal, name, previous, Buffer.byteLength(previous), reason, now);
      this.db.prepare(`
        DELETE FROM doc_revisions WHERE principal=? AND doc_name=? AND id NOT IN (
          SELECT id FROM doc_revisions WHERE principal=? AND doc_name=? ORDER BY id DESC LIMIT 20
        )
      `).run(this.principal, name, this.principal, name);
    }
    this.db.prepare('INSERT INTO doc_pending (doc_name, content) VALUES (?, ?)').run(name, content);
  }

  // Called under the same SQLite writer lock on open, reads and writes to serialize replay.
  applyPending() {
    const rows = this.db.prepare('SELECT doc_name, content FROM doc_pending').all() as { doc_name: DocName; content: string }[];
    for (const { doc_name, content } of rows) {
      if (this.directory) writePrivateDocument(join(this.directory, doc_name), content);
      else this.inMemory.set(doc_name, content);
      this.db.prepare('DELETE FROM doc_pending WHERE doc_name=?').run(doc_name);
    }
  }

  private update(name: DocName, reason: string, now: number, transform: (old: string) => string | undefined) {
    const content = transaction(this.db, () => {
      this.applyPending();
      const old = this.read(name) ?? (name === 'MEMORY.md' ? emptyMemory : '');
      const updated = transform(old);
      if (updated === undefined) return old;
      this.stage(name, updated, reason, now);
      return updated;
    });
    transaction(this.db, () => this.applyPending());
    return { bytes: Buffer.byteLength(content) };
  }

  patchMemory(patch: MemoryPatch, now = Date.now()) {
    return this.update('MEMORY.md', 'patch_memory:' + patch.op, now, old => applyMemoryPatch(old, patch, utcMonth(now)));
  }

  reflectionSnapshot() {
    return transaction(this.db, () => {
      this.applyPending();
      return this.reflectionState();
    });
  }

  private reflectionState(): ReflectionState {
    const row = this.db.prepare('SELECT max(id) AS revision FROM doc_revisions WHERE principal=?').get(this.principal);
    return {
      memoryMd: this.read('MEMORY.md') ?? emptyMemory,
      workingMd: this.read('WORKING.md') ?? '',
      revision: Number(row?.revision ?? 0),
    };
  }

  private matchesSnapshot(expected: ReflectionState) {
    const current = this.reflectionState();
    return current.revision === expected.revision && current.memoryMd === expected.memoryMd
      && current.workingMd === expected.workingMd;
  }

  updateCompactedWorking(expected: ReflectionState, content: string, reason: string) {
    this.update('WORKING.md', 'compaction:' + reason, Date.now(),
      () => this.matchesSnapshot(expected) ? content : undefined);
  }

  // Inside the episode close transaction, reject stale proposals before staging any document.
  stageReflection(expected: ReflectionState, changes: ReflectionChanges, now: number) {
    if (!this.matchesSnapshot(expected)) return;
    const month = utcMonth(now);
    let memory = expected.memoryMd;
    if (changes.consolidatedMemoryMd !== undefined) {
      try { memory = validateConsolidation(changes.consolidatedMemoryMd, memory, month); }
      catch (error) { if (!(error instanceof StateInputError)) throw error; }
    }
    for (const patch of changes.memoryOps ?? []) {
      try {
        const next = applyMemoryPatch(memory, patch, month);
        if (Buffer.byteLength(next) <= memoryBytes) memory = next;
      } catch (error) { if (!(error instanceof StateInputError)) throw error; }
    }
    this.stage('MEMORY.md', memory, 'episode_reflection', now);
    if (changes.workingMd !== undefined && Buffer.byteLength(changes.workingMd) <= workingBytes) {
      this.stage('WORKING.md', changes.workingMd, 'episode_reflection', now);
    }
  }

  updateWorking(content: string, reason = 'update_working', now = Date.now()) {
    return this.update('WORKING.md', reason, now, () => content);
  }

  consolidateMemory(content: string, now = Date.now()) {
    return this.update('MEMORY.md', 'consolidate_memory', now, old => validateConsolidation(content, old, utcMonth(now)));
  }
}

function stripBulletPrefix(line: string) {
  return line.trim().replace(/^-\s*(?:\[\d{4}-(?:0[1-9]|1[0-2])\]\s*)?/, '').trim();
}

function normalizeForDedupe(line: string) {
  return stripBulletPrefix(line).replace(/\s+/g, ' ').replace(/[。；;.,!！?？]+$/, '').trim().toLowerCase();
}

function isDuplicateBullet(existing: readonly string[], candidate: string) {
  const norm = normalizeForDedupe(candidate);
  if (!norm) return true;
  return existing.some(line => {
    const cur = normalizeForDedupe(line);
    if (cur === norm) return true;
    const shorter = cur.length <= norm.length ? cur : norm;
    const longer = cur.length <= norm.length ? norm : cur;
    if (shorter.length < 32 || shorter.length / longer.length < 0.8) return false;
    if (!longer.startsWith(shorter)) return false;
    const nextChar = longer[shorter.length] ?? '';
    return /[\s，,；;。.:：、\-—(（]/.test(nextChar);
  });
}

function validateConsolidation(content: string, old: string, month: string) {
  const normalized = renderMemory(parseMemory(content, month));
  const bytes = Buffer.byteLength(normalized);
  if (bytes > memoryBytes) throw new StateInputError('MEMORY.md exceeds 6144 UTF-8 bytes.');
  const oldBytes = Buffer.byteLength(old);
  if (oldBytes > Buffer.byteLength(emptyMemory) && bytes < oldBytes * consolidationMinRetention) {
    throw new StateInputError('Memory consolidation exceeds the 65% shrink limit.');
  }
  return normalized;
}

function applyMemoryPatch(old: string, patch: MemoryPatch, month: string) {
  const sections = parseMemory(old, month);
  const lines = sections[memorySections.indexOf(patch.section)];
  if (!lines) throw new StateInputError('Invalid memory section.');
  if (patch.op === 'add') {
    const bullet = memoryBullet(patch.content ?? '', month);
    const allBullets = sections.flat();
    if (isDuplicateBullet(allBullets, bullet)) return renderMemory(sections);
    lines.push(bullet);
  } else {
    const rawMatch = patch.match?.trim();
    if (!rawMatch) throw new StateInputError('A match is required to replace or remove a memory bullet.');
    let matching = lines.flatMap((line, index) => line.includes(rawMatch) ? [index] : []);
    if (matching.length === 0) {
      const stripped = stripBulletPrefix(rawMatch);
      if (stripped) {
        matching = lines.flatMap((line, index) => stripBulletPrefix(line).includes(stripped) ? [index] : []);
      }
    }
    if (matching.length !== 1) throw new StateInputError('The match must identify exactly one bullet in that section.');
    const index = matching[0]!;
    if (patch.op === 'remove') lines.splice(index, 1);
    else lines[index] = memoryBullet(patch.content ?? '', month);
  }
  return renderMemory(sections);
}
