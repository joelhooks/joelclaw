import type { Database } from "bun:sqlite";
import { posix } from "node:path";
import { firstExcludedCwd, headCwds, type IndexExcludeDecision } from "./index-exclude";

/**
 * Index exclusion state in sessions.db. Decisions live in `skipped_runs`, which reconcile and
 * validate already understand, plus `index_deferred` for captures waiting on their head:
 * - `index_excluded`: archived, never indexed. Sticky per source (see IndexExcludeDecision).
 * - `index_unknown`: archived, not indexed yet, because the head of its source could not be read.
 *   Its `index_deferred` row holds what is needed to index it once the head is known.
 * Both are self-covering (`covering_run_id = run_id`).
 */
export const INDEX_EXCLUDED_VERDICT = "index_excluded";
export const INDEX_UNKNOWN_VERDICT = "index_unknown";
/** Presence of this index means exclusion rows may exist; without it the sticky lookup is skipped. */
export const SKIPPED_SOURCE_INDEX = "skipped_runs_source_identity_idx";

/** Create what exclusion writes need. Call inside the write transaction. */
export function ensureExclusionSchema(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS skipped_runs (
    run_id TEXT PRIMARY KEY,
    covering_run_id TEXT NOT NULL,
    source_identity TEXT NOT NULL,
    prefix_group_identity TEXT NOT NULL,
    verdict TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    captured_at INTEGER NOT NULL,
    jsonl_path TEXT NOT NULL,
    jsonl_bytes INTEGER NOT NULL,
    jsonl_sha256 TEXT NOT NULL
  ) STRICT`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${SKIPPED_SOURCE_INDEX} ON skipped_runs(source_identity)`);
  db.exec(`CREATE TABLE IF NOT EXISTS index_deferred (
    run_id TEXT PRIMARY KEY,
    source_identity TEXT NOT NULL,
    from_offset INTEGER NOT NULL,
    capture_json TEXT NOT NULL
  ) STRICT`);
  db.exec(
    "CREATE INDEX IF NOT EXISTS index_deferred_source_idx ON index_deferred(source_identity, from_offset)",
  );
}

export function exclusionSchemaPresent(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(SKIPPED_SOURCE_INDEX) !== null
  );
}

function stickyExcluded(db: Database, source: string): boolean {
  return (
    db
      .query("SELECT 1 FROM skipped_runs WHERE source_identity = ? AND verdict = ? LIMIT 1")
      .get(source, INDEX_EXCLUDED_VERDICT) !== null
  );
}

/** Head cwd lists by database and source. A head never changes, so only found heads are cached. */
const headCache = new Map<string, readonly string[]>();
const HEAD_CACHE_CAP = 4096;

/** Harness cwds of the source's head segment (offset 0), or null when it cannot be found or read. */
export function resolveHeadCwds(
  db: Database,
  databasePath: string | undefined,
  source: string,
): readonly string[] | null {
  const key = `${databasePath ?? ""}\0${source}`;
  const cached = headCache.get(key);
  if (cached) return cached;
  const head = db
    .query("SELECT jsonl_path FROM runs WHERE source_identity = ? AND from_offset = 0 LIMIT 1")
    .get(source) as { jsonl_path: string } | null;
  if (!head) return null;
  const cwds = headCwds(head.jsonl_path);
  if (cwds === null) return null;
  if (headCache.size >= HEAD_CACHE_CAP) headCache.clear();
  headCache.set(key, cwds);
  return cwds;
}

/**
 * Decide index exclusion for one capture. Reads only; runs before the write lock.
 * Returns undefined when there is nothing to decide: no prefixes configured and no sticky row.
 *
 * Order: a sticky source row; the segment's own cwd (a match is final); for a head segment, kept;
 * for a later segment, its head decides, before any non-matching cwd of its own is trusted, so a
 * protected session stays excluded after a `cd`. A later segment whose head cannot be read is
 * `unknown` and fails closed.
 */
export function decideIndexExclusion(
  db: Database,
  input: { databasePath?: string; sourceIdentity?: string; fromOffset?: number },
  cwds: readonly string[],
  prefixes: readonly string[],
): IndexExcludeDecision | undefined {
  const source = input.sourceIdentity;
  if (source !== undefined && exclusionSchemaPresent(db) && stickyExcluded(db, source))
    return { decision: "excluded", via: "sticky" };
  if (prefixes.length === 0) return undefined;
  const own = firstExcludedCwd(cwds, prefixes);
  if (own) return { decision: "excluded", via: "cwd", ...own };
  if (source === undefined || !input.fromOffset) return { decision: "kept", via: "cwd" };
  const head = resolveHeadCwds(db, input.databasePath, source);
  if (head === null) return { decision: "unknown" };
  const fromHead = firstExcludedCwd(head, prefixes);
  return fromHead
    ? { decision: "excluded", via: "head", ...fromHead }
    : { decision: "kept", via: "head" };
}

/** What a skip row and a later index need. Structurally a subset of SessionCaptureAppendInput. */
export interface DeferredCapture {
  runId: string;
  userId: string;
  machineId: string;
  agentRuntime: string;
  conversationId?: string;
  parentRunId?: string;
  sourceIdentity?: string;
  fromOffset?: number;
  toOffset?: number;
  tags?: string[];
  startedAt: number;
  capturedAt: number;
  jsonlPath: string;
  jsonlBytes: number;
  jsonlSha256: string;
}

export function deferredCapture(input: DeferredCapture): DeferredCapture {
  return {
    runId: input.runId,
    userId: input.userId,
    machineId: input.machineId,
    agentRuntime: input.agentRuntime,
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
    ...(input.sourceIdentity === undefined ? {} : { sourceIdentity: input.sourceIdentity }),
    ...(input.fromOffset === undefined ? {} : { fromOffset: input.fromOffset }),
    ...(input.toOffset === undefined ? {} : { toOffset: input.toOffset }),
    tags: input.tags ?? [],
    startedAt: input.startedAt,
    capturedAt: input.capturedAt,
    jsonlPath: input.jsonlPath,
    jsonlBytes: input.jsonlBytes,
    jsonlSha256: input.jsonlSha256,
  };
}

/**
 * Record a skip for one capture. An `index_unknown` row upgrades to `index_excluded`, never the
 * other way. Returns "conflict" when the run ID already has a skip row for different bytes.
 */
export function recordSkip(
  db: Database,
  capture: DeferredCapture,
  sourceIdentity: string,
  verdict: typeof INDEX_EXCLUDED_VERDICT | typeof INDEX_UNKNOWN_VERDICT,
): "recorded" | "exists" | "conflict" {
  ensureExclusionSchema(db);
  const prior = db
    .query("SELECT verdict, jsonl_sha256 FROM skipped_runs WHERE run_id = ?")
    .get(capture.runId) as { verdict: string; jsonl_sha256: string } | null;
  if (prior && prior.jsonl_sha256 !== capture.jsonlSha256) return "conflict";
  if (prior) {
    if (prior.verdict === INDEX_UNKNOWN_VERDICT && verdict === INDEX_EXCLUDED_VERDICT) {
      db.query("UPDATE skipped_runs SET verdict = ? WHERE run_id = ?").run(verdict, capture.runId);
      db.query("DELETE FROM index_deferred WHERE run_id = ?").run(capture.runId);
    }
    return "exists";
  }
  db.query(`INSERT INTO skipped_runs (
    run_id, covering_run_id, source_identity, prefix_group_identity, verdict,
    started_at, captured_at, jsonl_path, jsonl_bytes, jsonl_sha256
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    capture.runId,
    capture.runId,
    sourceIdentity,
    sourceIdentity,
    verdict,
    capture.startedAt,
    capture.capturedAt,
    capture.jsonlPath,
    capture.jsonlBytes,
    capture.jsonlSha256,
  );
  if (verdict === INDEX_UNKNOWN_VERDICT) {
    db.query(
      "INSERT OR REPLACE INTO index_deferred (run_id, source_identity, from_offset, capture_json) VALUES (?, ?, ?, ?)",
    ).run(
      capture.runId,
      sourceIdentity,
      capture.fromOffset ?? 0,
      JSON.stringify(deferredCapture(capture)),
    );
  }
  return "recorded";
}

/** What indexing one deferred capture did. "stuck" leaves it deferred (blob gone, conflict). */
export type DeferredOutcome = "indexed" | "covered" | "excluded" | "stuck";

export interface DeferredResolution {
  indexed: number;
  excluded: number;
  stuck: number;
}

function hasDeferred(db: Database): boolean {
  return (
    db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'index_deferred'")
      .get() !== null
  );
}

/**
 * Settle a source's deferred captures once its decision is known. Call inside the write transaction.
 * Excluded: each `index_unknown` row becomes `index_excluded`. Kept: `indexOne` indexes each in
 * cursor order; it may still exclude one whose own cwd matches, and leaves any it cannot read.
 */
export function resolveDeferred(
  db: Database,
  source: string,
  decision: "excluded" | "kept",
  indexOne: (capture: DeferredCapture) => DeferredOutcome,
): DeferredResolution {
  const result: DeferredResolution = { indexed: 0, excluded: 0, stuck: 0 };
  if (!hasDeferred(db)) return result;
  const rows = db
    .query(
      "SELECT run_id, capture_json FROM index_deferred WHERE source_identity = ? ORDER BY from_offset",
    )
    .all(source) as Array<{ run_id: string; capture_json: string }>;
  for (const row of rows) {
    const outcome =
      decision === "excluded"
        ? "excluded"
        : indexOne(JSON.parse(row.capture_json) as DeferredCapture);
    if (outcome === "stuck") {
      result.stuck += 1;
      continue;
    }
    if (outcome === "excluded") {
      db.query("UPDATE skipped_runs SET verdict = ? WHERE run_id = ? AND verdict = ?").run(
        INDEX_EXCLUDED_VERDICT,
        row.run_id,
        INDEX_UNKNOWN_VERDICT,
      );
      result.excluded += 1;
    } else {
      db.query("DELETE FROM skipped_runs WHERE run_id = ? AND verdict = ?").run(
        row.run_id,
        INDEX_UNKNOWN_VERDICT,
      );
      result.indexed += 1;
    }
    db.query("DELETE FROM index_deferred WHERE run_id = ?").run(row.run_id);
  }
  return result;
}

/** Sources with deferred captures, each with the earliest one (for its decision). */
export function deferredSources(db: Database): Array<{ source: string; fromOffset: number }> {
  if (!hasDeferred(db)) return [];
  return (
    db
      .query(
        "SELECT source_identity AS source, min(from_offset) AS fromOffset FROM index_deferred GROUP BY source_identity",
      )
      .all() as Array<{ source: string; fromOffset: number }>
  ).filter((row) => row.fromOffset > 0);
}

export interface RecordExclusionsOptions {
  /** Source identities to exclude outright. */
  sources?: readonly string[];
  /** Exclude every source whose head cwd sits under one of these prefixes. */
  prefixes?: readonly string[];
  /** Root for relative `jsonl_path` values (legacy whole-file runs). */
  runStore?: string;
}

export interface RecordExclusionsResult {
  sources: string[];
  run_ids: string[];
  /** Head runs whose blob could not be read, so their source could not be judged. */
  unreadable_heads: number;
}

/**
 * Record whole sources as `index_excluded` from their existing runs, before a purge deletes those
 * runs: each run gets a self-covering skip row, so the source stays excluded (sticky) after its runs
 * and chunks are gone, and any deferred captures of it become excluded. Writes inside the caller's
 * transaction; with `dryRun` it only reports. Prefix mode reads the head blob of every head run
 * (offset 0, or a whole-file legacy run).
 */
export function recordIndexExclusions(
  db: Database,
  options: RecordExclusionsOptions,
  dryRun = false,
): RecordExclusionsResult {
  const targets = new Set(options.sources ?? []);
  let unreadable = 0;
  const prefixes = options.prefixes ?? [];
  if (prefixes.length > 0) {
    const heads = db
      .query(
        "SELECT source_identity, jsonl_path FROM runs WHERE from_offset = 0 OR from_offset IS NULL",
      )
      .all() as Array<{ source_identity: string; jsonl_path: string }>;
    for (const head of heads) {
      if (targets.has(head.source_identity)) continue;
      const path = posix.isAbsolute(head.jsonl_path)
        ? head.jsonl_path
        : options.runStore
          ? posix.join(options.runStore, head.jsonl_path)
          : undefined;
      const cwds = path ? headCwds(path) : null;
      if (cwds === null) {
        unreadable += 1;
        continue;
      }
      if (firstExcludedCwd(cwds, prefixes)) targets.add(head.source_identity);
    }
  }
  const runs: Array<DeferredCapture & { source: string }> = [];
  const select = db.query(
    "SELECT run_id, started_at, captured_at, jsonl_path, jsonl_bytes, jsonl_sha256 FROM runs WHERE source_identity = ?",
  );
  for (const source of targets) {
    for (const run of select.all(source) as Array<{
      run_id: string;
      started_at: number;
      captured_at: number;
      jsonl_path: string;
      jsonl_bytes: number;
      jsonl_sha256: string;
    }>) {
      runs.push({
        source,
        runId: run.run_id,
        userId: "",
        machineId: "",
        agentRuntime: "",
        startedAt: run.started_at,
        capturedAt: run.captured_at,
        jsonlPath: run.jsonl_path,
        jsonlBytes: run.jsonl_bytes,
        jsonlSha256: run.jsonl_sha256,
      });
    }
  }
  // A source with no runs left still needs a row to stay excluded: one self-covering marker.
  const covered = new Set(runs.map((run) => run.source));
  for (const source of targets) {
    if (covered.has(source)) continue;
    runs.push({
      source,
      runId: `index-exclude:${source}`,
      userId: "",
      machineId: "",
      agentRuntime: "",
      startedAt: 0,
      capturedAt: Date.now(),
      jsonlPath: "",
      jsonlBytes: 0,
      jsonlSha256: "",
    });
  }
  if (!dryRun) {
    ensureExclusionSchema(db);
    const insert = db.query(`INSERT OR IGNORE INTO skipped_runs (
      run_id, covering_run_id, source_identity, prefix_group_identity, verdict,
      started_at, captured_at, jsonl_path, jsonl_bytes, jsonl_sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const run of runs)
      insert.run(
        run.runId,
        run.runId,
        run.source,
        run.source,
        INDEX_EXCLUDED_VERDICT,
        run.startedAt,
        run.capturedAt,
        run.jsonlPath,
        run.jsonlBytes,
        run.jsonlSha256,
      );
    for (const source of targets) resolveDeferred(db, source, "excluded", () => "stuck");
  }
  return {
    sources: [...targets].sort(),
    run_ids: runs.map((run) => run.runId),
    unreadable_heads: unreadable,
  };
}
