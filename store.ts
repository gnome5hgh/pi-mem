// src/store.ts
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { getDataDir } from "./config.ts";

export interface Observation {
  id: number;
  project: string;
  sessionFile: string;
  toolName: string;
  args: string;
  output: string;
  isError: number;
  createdAtEpoch: number;
}

export interface SessionSummary {
  id: number;
  project: string;
  sessionFile: string;
  request: string;
  investigated: string;
  learned: string;
  completed: string;
  nextSteps: string;
  model: string;
  createdAtEpoch: number;
}

export interface SearchHit {
  kind: "observation" | "session";
  id: number;
  project: string;
  sessionFile: string;
  text: string;
  createdAtEpoch: number;
}

export interface ListResult<T> {
  items: T[];
  total: number;
}

// Union shape for the merged timeline feed. Observation fields are present when
// kind === "observation"; session fields when kind === "session".
export interface TimelineItem {
  kind: "observation" | "session";
  id: number;
  project: string;
  sessionFile: string;
  epoch: number;
  toolName?: string;
  args?: string;
  output?: string;
  isError?: number;
  request?: string;
  investigated?: string;
  learned?: string;
  completed?: string;
  nextSteps?: string;
  model?: string;
}

function clamp(n: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function truncateOutput(text: string, maxBytes = 2048): string {
  // Byte-accurate: text.length counts UTF-16 code units, which understates the
  // UTF-8 size of CJK/emoji. Measure bytes and binary-search the longest prefix
  // that fits the budget so the result never exceeds maxBytes.
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // If the budget cut inside a surrogate pair (emoji / astral plane),
  // slice(0, lo) leaves a lone high surrogate which is invalid UTF-16.
  // Drop the orphaned surrogate so the result is a well-formed string.
  if (lo > 0 && (text.charCodeAt(lo - 1) & 0xFC00) === 0xD800) {
    lo--;
  }
  return text.slice(0, lo);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  session_file TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args TEXT NOT NULL,
  output TEXT,
  is_error INTEGER NOT NULL DEFAULT 0,
  created_at_epoch INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_project_time ON observations(project, created_at_epoch DESC);
CREATE INDEX IF NOT EXISTS idx_obs_session ON observations(session_file, created_at_epoch);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  session_file TEXT NOT NULL,
  request TEXT,
  investigated TEXT,
  learned TEXT,
  completed TEXT,
  next_steps TEXT,
  model TEXT,
  created_at_epoch INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_project_time ON sessions(project, created_at_epoch DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_session ON sessions(session_file);
-- Covering index for getLastSummaryTime: (session_file, created_at_epoch) lets
-- the MAX() cursor lookup run as an index-only scan (EXPLAIN QUERY PLAN:
-- "COVERING INDEX") instead of reading every matching table row.
CREATE INDEX IF NOT EXISTS idx_sessions_session_time ON sessions(session_file, created_at_epoch);

CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
  tool_name, args, output, content='observations', content_rowid='id'
);
CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  request, investigated, learned, completed, next_steps,
  content='sessions', content_rowid='id'
);
CREATE TRIGGER IF NOT EXISTS observations_ai AFTER INSERT ON observations BEGIN
  INSERT INTO observations_fts(rowid, tool_name, args, output) VALUES (new.id, new.tool_name, new.args, new.output);
END;
CREATE TRIGGER IF NOT EXISTS observations_ad AFTER DELETE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, tool_name, args, output) VALUES ('delete', old.id, old.tool_name, old.args, old.output);
END;
CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
  INSERT INTO sessions_fts(rowid, request, investigated, learned, completed, next_steps) VALUES (new.id, new.request, new.investigated, new.learned, new.completed, new.next_steps);
END;
CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
  INSERT INTO sessions_fts(sessions_fts, rowid, request, investigated, learned, completed, next_steps) VALUES ('delete', old.id, old.request, old.investigated, old.learned, old.completed, old.next_steps);
END;
`;

export class MemStore {
  private db: DatabaseSync;
  private defaultPath: string;
  private lastEpoch = 0;

  constructor(dbPath?: string, opts: { busyTimeoutMs?: number } = {}) {
    this.defaultPath = dbPath ?? join(getDataDir(), "mem.db");
    if (!dbPath) mkdirSync(getDataDir(), { recursive: true });
    this.db = new DatabaseSync(this.defaultPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    // Cross-process safety: multiple pi processes (e.g., two sessions) share
    // one mem.db. The default busy timeout is 0 — a write colliding with
    // another process's write lock throws SQLITE_BUSY instantly and the
    // observation is lost. busy_timeout makes writers wait and retry instead.
    this.db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? 5000}`);
    this.db.exec(SCHEMA);
    // Seed from the max epoch in either table so observation epochs stay strictly
    // increasing above existing sessions data too (later tasks insert sessions).
    const row = this.db
      .prepare(
        "SELECT MAX(created_at_epoch) AS m FROM (SELECT created_at_epoch FROM observations UNION ALL SELECT created_at_epoch FROM sessions)",
      )
      .get() as { m: number | null } | undefined;
    this.lastEpoch = row?.m ?? 0;
  }

  close(): void {
    this.db.close();
  }

  getProjectName(cwd: string): string {
    try {
      const res = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      if (res.status === 0 && res.stdout.trim()) {
        const root = res.stdout.trim().replace(/[\\/]+$/, "");
        return root.split(/[\\/]/).pop() ?? "unknown-project";
      }
    } catch {
      // fall through to cwd basename
    }
    const base = cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    return base && base.length > 0 ? base : "unknown-project";
  }

  addObservation(input: { project: string; sessionFile: string; toolName: string; args: string; output: string; isError: boolean }): Observation {
    // Epochs are strictly increasing. Date.now() provides a rough wall-clock
    // floor; lastEpoch + 1 is what actually prevents ties when back-to-back
    // inserts land in the same clock tick. The seed in the constructor keeps
    // epochs above anything already persisted, so > and <= partition cleanly
    // when the boundary is an epoch observed from this store.
    const epoch = Math.max(Date.now(), this.lastEpoch + 1);
    this.lastEpoch = epoch;
    // RETURNING returns the stored row (with truncated args/output), so SSE
    // broadcasts and callers see exactly what was persisted.
    return this.db
      .prepare(
        `INSERT INTO observations (project, session_file, tool_name, args, output, is_error, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING id, project, session_file AS sessionFile, tool_name AS toolName, args, output, is_error AS isError, created_at_epoch AS createdAtEpoch`,
      )
      .get(input.project, input.sessionFile, input.toolName, truncateOutput(input.args), truncateOutput(input.output), input.isError ? 1 : 0, epoch) as unknown as Observation;
  }

  getObservationsSince(sessionFile: string, sinceEpoch: number): Observation[] {
    return this.db
      .prepare(
        "SELECT id, project, session_file AS sessionFile, tool_name AS toolName, args, output, is_error AS isError, created_at_epoch AS createdAtEpoch FROM observations WHERE session_file = ? AND created_at_epoch > ? ORDER BY created_at_epoch ASC",
      )
      .all(sessionFile, sinceEpoch) as unknown as Observation[];
  }

  addSession(input: { project: string; sessionFile: string; request: string; investigated: string; learned: string; completed: string; nextSteps: string; model: string; createdAtEpoch?: number }): SessionSummary {
    // Same strictly-increasing epoch discipline as observations: sessions share
    // the store-wide counter so recency ordering is exact even on coarse clocks.
    // Optional explicit epoch: summarize.ts stamps sessions with its
    // summarizeStart so the session row doubles as the incremental cursor
    // (cursor == cleanup cutoff), keeping observations written during the LLM
    // call alive for the next round.
    // Tradeoff: an explicit epoch may land below lastEpoch (wall-clock is taken
    // after the prior observations were recorded, possibly behind the counter
    // bumped by another process), so session rows can be non-monotonic. That is
    // safe because the caller guarantees epoch-ordering semantics: summarizeStart
    // is taken after all prior observations for that session exist, so the
    // incremental cursor (MAX(sessions.created_at_epoch) per session_file)
    // still partitions that session's observations correctly. lastEpoch itself
    // stays monotonic (Math.max below), so future auto epochs are unaffected.
    const epoch = input.createdAtEpoch ?? Math.max(Date.now(), this.lastEpoch + 1);
    this.lastEpoch = Math.max(this.lastEpoch, epoch);
    // RETURNING returns the stored row so summarize.ts can report the inserted
    // summary back for SSE broadcast.
    return this.db
      .prepare(
        `INSERT INTO sessions (project, session_file, request, investigated, learned, completed, next_steps, model, created_at_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, project, session_file AS sessionFile, request, investigated, learned, completed, next_steps AS nextSteps, model, created_at_epoch AS createdAtEpoch`,
      )
      .get(input.project, input.sessionFile, input.request, input.investigated, input.learned, input.completed, input.nextSteps, input.model, epoch) as unknown as SessionSummary;
  }

  // Latest summary time for a session: MAX(created_at_epoch) over its rows in
  // the sessions table, 0 if it has never been summarized. Index-only scan via
  // idx_sessions_session_time, so it is one query with no cap and no table reads.
  getLastSummaryTime(sessionFile: string): number {
    const row = this.db
      .prepare("SELECT MAX(created_at_epoch) AS m FROM sessions WHERE session_file = ?")
      .get(sessionFile) as { m: number | null } | undefined;
    return row?.m ?? 0;
  }

  getRecentSessions(project: string, limit: number): SessionSummary[] {
    limit = Math.min(Math.max(limit, 1), 100);
    return this.db
      .prepare(
        "SELECT id, project, session_file AS sessionFile, request, investigated, learned, completed, next_steps AS nextSteps, model, created_at_epoch AS createdAtEpoch FROM sessions WHERE project = ? ORDER BY created_at_epoch DESC LIMIT ?",
      )
      .all(project, limit) as unknown as SessionSummary[];
  }

  searchFts(match: string, opts: { project?: string; allProjects?: boolean; limit: number }): SearchHit[] {
    const limit = Math.min(Math.max(opts.limit, 1), 50);
    // This is the SQL layer: callers pass a ready-made FTS5 MATCH expression
    // (built by buildFtsMatch in search.ts, the single tokenization point) and
    // it is applied verbatim. An empty expression matches nothing.
    if (match.trim().length === 0) return [];
    const projectFilter = opts.allProjects ? "" : " AND project = ?";
    const params: unknown[] = opts.allProjects ? [limit] : [opts.project, limit];
    // bm25() returns the NEGATED BM25 score (always <= 0): the more negative
    // the value, the better the match (verified empirically; matches classic
    // BM25 theory). So ASC is best-first — the canonical `ORDER BY bm25(fts)`
    // idiom. Do NOT flip to DESC: that would return worst-first. The
    // created_at_epoch DESC tie-break mirrors the JS merge sort below so ties
    // straddling the per-table LIMIT keep the newest hits.
    const obs = this.db
      .prepare(
        `SELECT o.id, o.project, o.session_file, o.tool_name, o.output, o.created_at_epoch, bm25(observations_fts) AS b
         FROM observations_fts JOIN observations o ON o.id = observations_fts.rowid
         WHERE observations_fts MATCH ?${projectFilter}
         ORDER BY b ASC, created_at_epoch DESC LIMIT ?`,
      )
      .all(match, ...params) as unknown as Array<{ id: number; project: string; session_file: string; tool_name: string; output: string | null; created_at_epoch: number; b: number }>;
    const sess = this.db
      .prepare(
        `SELECT s.id, s.project, s.session_file, s.request, s.created_at_epoch, bm25(sessions_fts) AS b
         FROM sessions_fts JOIN sessions s ON s.id = sessions_fts.rowid
         WHERE sessions_fts MATCH ?${projectFilter}
         ORDER BY b ASC, created_at_epoch DESC LIMIT ?`,
      )
      .all(match, ...params) as unknown as Array<{ id: number; project: string; session_file: string; request: string | null; created_at_epoch: number; b: number }>;
    const scored: Array<{ hit: SearchHit; b: number }> = [
      ...obs.map((o) => ({ b: o.b, hit: { kind: "observation" as const, id: o.id, project: o.project, sessionFile: o.session_file, text: `[${o.tool_name}] ${o.output ?? ""}`, createdAtEpoch: o.created_at_epoch } })),
      ...sess.map((s) => ({ b: s.b, hit: { kind: "session" as const, id: s.id, project: s.project, sessionFile: s.session_file, text: `Request: ${s.request ?? ""}`, createdAtEpoch: s.created_at_epoch } })),
    ];
    // BM25 first (b ASC == best first: more negative = better), then recency
    // tie-break (newer first). Both tables' queries already return their top
    // `limit` matches, so the overall top-k (k <= limit) is contained here.
    scored.sort((a, z) => a.b - z.b || z.hit.createdAtEpoch - a.hit.createdAtEpoch);
    return scored.slice(0, limit).map((s) => s.hit);
  }

  listObservations(opts: { project?: string; offset?: number; limit?: number }): ListResult<Observation> {
    const limit = clamp(opts.limit, 1, 200, 50);
    const offset = Math.max(opts.offset ?? 0, 0);
    const where = opts.project ? "WHERE project = ?" : "";
    const whereArgs = opts.project ? [opts.project] : [];
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM observations ${where}`).get(...whereArgs) as { c: number }).c;
    const items = this.db
      .prepare(
        `SELECT id, project, session_file AS sessionFile, tool_name AS toolName, args, output, is_error AS isError, created_at_epoch AS createdAtEpoch
         FROM observations ${where}
         ORDER BY created_at_epoch DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...whereArgs, limit, offset) as unknown as Observation[];
    return { items, total };
  }

  listSessions(opts: { project?: string; offset?: number; limit?: number }): ListResult<SessionSummary> {
    const limit = clamp(opts.limit, 1, 200, 50);
    const offset = Math.max(opts.offset ?? 0, 0);
    const where = opts.project ? "WHERE project = ?" : "";
    const whereArgs = opts.project ? [opts.project] : [];
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM sessions ${where}`).get(...whereArgs) as { c: number }).c;
    const items = this.db
      .prepare(
        `SELECT id, project, session_file AS sessionFile, request, investigated, learned, completed, next_steps AS nextSteps, model, created_at_epoch AS createdAtEpoch
         FROM sessions ${where}
         ORDER BY created_at_epoch DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...whereArgs, limit, offset) as unknown as SessionSummary[];
    return { items, total };
  }

  getProjects(): string[] {
    const rows = this.db
      .prepare(
        "SELECT project FROM (SELECT DISTINCT project FROM observations UNION SELECT DISTINCT project FROM sessions) ORDER BY project",
      )
      .all() as Array<{ project: string }>;
    return rows.map((r) => r.project);
  }

  getProjectStats(): Array<{ project: string; observations: number; sessions: number }> {
    const obs = this.db.prepare("SELECT project, COUNT(*) AS c FROM observations GROUP BY project").all() as Array<{ project: string; c: number }>;
    const sess = this.db.prepare("SELECT project, COUNT(*) AS c FROM sessions GROUP BY project").all() as Array<{ project: string; c: number }>;
    const map = new Map<string, { project: string; observations: number; sessions: number }>();
    for (const r of obs) map.set(r.project, { project: r.project, observations: r.c, sessions: 0 });
    for (const r of sess) {
      const e = map.get(r.project) ?? { project: r.project, observations: 0, sessions: 0 };
      e.sessions = r.c;
      map.set(r.project, e);
    }
    return [...map.values()].sort((a, b) => a.project.localeCompare(b.project));
  }

  // Merged chronological feed. Both tables are queried with a per-table cap of
  // offset + limit; the merged slice is exact for the common case (sparse
  // observations + dominant sessions). Documented approximation when either
  // table is dense past the cap.
  getTimeline(opts: { project?: string; offset?: number; limit?: number }): TimelineItem[] {
    const limit = clamp(opts.limit, 1, 200, 50);
    const offset = Math.max(opts.offset ?? 0, 0);
    const cap = offset + limit;
    const where = opts.project ? "WHERE project = ?" : "";
    const whereArgs = opts.project ? [opts.project] : [];
    const obs = this.db
      .prepare(
        `SELECT id, project, session_file AS sessionFile, tool_name AS toolName, args, output, is_error AS isError, created_at_epoch AS epoch
         FROM observations ${where} ORDER BY created_at_epoch DESC, id DESC LIMIT ?`,
      )
      .all(...whereArgs, cap) as unknown as Array<TimelineItem>;
    const sess = this.db
      .prepare(
        `SELECT id, project, session_file AS sessionFile, request, investigated, learned, completed, next_steps AS nextSteps, model, created_at_epoch AS epoch
         FROM sessions ${where} ORDER BY created_at_epoch DESC, id DESC LIMIT ?`,
      )
      .all(...whereArgs, cap) as unknown as Array<TimelineItem>;
    const merged = [
      ...obs.map((o) => ({ ...o, kind: "observation" as const })),
      ...sess.map((s) => ({ ...s, kind: "session" as const })),
    ].sort((a, z) => z.epoch - a.epoch || z.id - a.id);
    return merged.slice(offset, offset + limit);
  }

  clearProject(project?: string): void {
    if (!project || project === "all") {
      this.db.exec("DELETE FROM observations; DELETE FROM sessions;");
    } else {
      this.db.prepare("DELETE FROM observations WHERE project = ?").run(project);
      this.db.prepare("DELETE FROM sessions WHERE project = ?").run(project);
    }
  }

  stats(): { observations: number; sessions: number; dbBytes: number } {
    const obs = this.db.prepare("SELECT COUNT(*) AS c FROM observations").get() as { c: number };
    const sess = this.db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number };
    let dbBytes = 0;
    try {
      dbBytes = statSync(this.defaultPath).size;
      const walPath = this.defaultPath + "-wal";
      if (existsSync(walPath)) dbBytes += statSync(walPath).size;
    } catch {
      dbBytes = 0;
    }
    return { observations: obs.c, sessions: sess.c, dbBytes };
  }

  deleteObservationsBefore(sessionFile: string, cutoffEpoch: number): void {
    // <= (not <) so that getObservationsSince(…, cutoff) partitions cleanly:
    // everything at or before the cutoff is gone, everything after remains.
    this.db.prepare("DELETE FROM observations WHERE session_file = ? AND created_at_epoch <= ?").run(sessionFile, cutoffEpoch);
  }

  deleteSessionsByIds(ids: number[]): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => "?").join(",");
    const res = this.db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...ids);
    return Number(res.changes);
  }

  // Observations are normally cleaned up right after each summarization, so
  // any row older than maxAgeDays is orphaned (a session that never got
  // summarized, or a summarization that kept failing). Delete them so stale
  // residue does not linger forever.
  deleteOrphanObservations(maxAgeDays: number): number {
    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    const res = this.db.prepare("DELETE FROM observations WHERE created_at_epoch <= ?").run(cutoff);
    return Number(res.changes);
  }
}
