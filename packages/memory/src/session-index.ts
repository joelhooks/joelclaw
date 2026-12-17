import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chunkTurns, detectFormat, extractTurns, type JsonlFormat, parseJsonl } from "./chunking";
import {
  firstExcludedCwd,
  harnessCwds,
  type IndexExcludeDecision,
  indexExcludeFromEnv,
} from "./index-exclude";
import {
  type DeferredCapture,
  type DeferredOutcome,
  type DeferredResolution,
  decideIndexExclusion,
  deferredSources,
  exclusionSchemaPresent,
  INDEX_EXCLUDED_VERDICT,
  INDEX_UNKNOWN_VERDICT,
  type RecordExclusionsOptions,
  type RecordExclusionsResult,
  recordIndexExclusions,
  recordSkip,
  resolveDeferred,
} from "./index-exclusion";
import {
  acquireSessionIndexConnection,
  commitSessionIndex,
  dropSessionIndexConnection,
  measureIndexPhase,
  type SessionIndexTimings,
} from "./session-index-connection";

export {
  closeSessionIndexConnections,
  handleTerminationSignal,
  migrateSessionIndex,
  peekSessionIndexConnection,
  SessionIndexReplacedError,
  sessionIndexConnectionStats,
} from "./session-index-connection";

export interface SessionCaptureAppendInput {
  databasePath: string;
  capturePath: string;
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
  busyTimeoutMs?: number;
  /** Fail-open alarm on a new handle without the manually prepared covering index. */
  onCursorIndexMissing?: () => void;
  checkpointEveryCommits?: number;
  checkpointMode?: "PASSIVE" | "RESTART" | "TRUNCATE";
  /**
   * Absolute cwd prefixes whose sessions are archived but not indexed. Defaults to
   * `SESSION_INDEX_EXCLUDE` (see index-exclude.ts). Empty still honours sticky `index_excluded`
   * rows. `false` turns exclusion off entirely, for a writer whose verdict store cannot record it.
   */
  indexExclude?: readonly string[] | false;
  /** Test seam: runs after analysis, just before the write lock is taken. */
  beforeWriteLock?: () => void;
}

export interface SessionCaptureAppendResult {
  /**
   * `index_excluded`: accepted and recorded in skipped_runs, with no chunks written.
   * `index_unknown`: accepted, not indexed yet; its source's head could not be read (fail closed).
   */
  status: "appended" | "already_indexed" | "index_excluded" | "index_unknown";
  run_id: string;
  chunk_count: number;
  turn_count: number;
  text_bytes: number;
  phase_ms: SessionIndexTimings;
  /** Verified incoming blob analysis, even when an existing row wins dedupe. */
  analysis: { turn_count: number; chunk_count: number; format: JsonlFormat };
  freshness_timestamp: number;
  source_identity: string;
  duration_ms: number;
  /** Present when exclusion decided something: prefixes configured, or a sticky source. */
  index_exclude?: IndexExcludeDecision;
  /** Deferred captures of this source settled by this append. */
  deferred_resolved?: DeferredResolution;
}

let envExclude: { raw: string | undefined; prefixes: readonly string[] } | undefined;
function defaultIndexExclude(): readonly string[] {
  const raw = process.env.SESSION_INDEX_EXCLUDE;
  if (!envExclude || envExclude.raw !== raw)
    envExclude = { raw, prefixes: indexExcludeFromEnv().prefixes };
  return envExclude.prefixes;
}

export class SessionIndexConflictError extends Error {
  readonly code = "SESSION_INDEX_RUN_CONFLICT";

  constructor(readonly runId: string) {
    super(`session index Run ${runId} already exists with different JSONL bytes`);
    this.name = "SessionIndexConflictError";
  }
}

export class SessionCaptureBlobReadError extends Error {
  constructor(cause: unknown) {
    super("session capture blob read failed", { cause });
  }
}

export class SessionCaptureBlobMismatchError extends Error {
  readonly code = "SESSION_CAPTURE_BLOB_MISMATCH";
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** What identifies one capture against the index: its Run, its bytes and its source cursor. */
export interface SessionCaptureIdentity {
  runId: string;
  sourceIdentity?: string;
  fromOffset?: number;
  toOffset?: number;
  jsonlBytes: number;
  jsonlSha256: string;
}

export interface IndexedRunByRunId {
  jsonl_sha256: string;
  jsonl_bytes: number;
  chunk_count: number;
  captured_at: number;
  source_identity: string;
  from_offset: number | null;
  to_offset: number | null;
  /** Absent on rows read by appendSessionCapture, which never needed it. */
  turn_count?: number;
}

export interface IndexedRunByCursor {
  run_id: string;
  jsonl_path: string;
  jsonl_bytes: number;
  jsonl_sha256: string;
  to_offset: number | null;
  chunk_count: number;
  captured_at: number;
  source_identity: string;
}

/**
 * The index rows that decide a capture's identity, read in precedence order:
 * the Run itself, then the exact source cursor, then any overlapping range.
 * Reading stops at the first row found, as the decision only needs that one.
 */
export type SessionIndexIdentityRows =
  | { kind: "run"; row: IndexedRunByRunId }
  | { kind: "cursor"; row: IndexedRunByCursor }
  | { kind: "overlap"; run_id: string }
  | { kind: "none" };

export type SessionIndexIdentityDecision =
  | {
      status: "already_indexed";
      /** Which row matched: the same Run, or another Run at the same cursor. */
      matched: "run" | "cursor";
      run_id: string;
      chunk_count: number;
      freshness_timestamp: number;
      source_identity: string;
      turn_count?: number;
    }
  | { status: "new" };

/** Throws when the blob on disk is not the one the capture names. */
export function verifySessionCaptureBlob(identity: SessionCaptureIdentity, blob: Uint8Array): void {
  if (blob.length !== identity.jsonlBytes) {
    throw new SessionCaptureBlobMismatchError(
      `session index byte mismatch for ${identity.runId}: event=${identity.jsonlBytes} disk=${blob.length}`,
    );
  }
  const digest = sha256(blob);
  if (digest !== identity.jsonlSha256) {
    throw new SessionCaptureBlobMismatchError(
      `session index SHA-256 mismatch for ${identity.runId}: event=${identity.jsonlSha256} disk=${digest}`,
    );
  }
}

/** Read the rows that decide a capture's identity. Needs the cursor columns. */
export function readSessionIndexIdentityRows(
  db: Database,
  identity: SessionCaptureIdentity,
  options: { withTurnCount?: boolean } = {},
): SessionIndexIdentityRows {
  const fromOffset = Number.isSafeInteger(identity.fromOffset) ? identity.fromOffset : undefined;
  const existing = db
    .query(`SELECT jsonl_sha256, jsonl_bytes, chunk_count, captured_at,
        source_identity, from_offset, to_offset${options.withTurnCount ? ", turn_count" : ""}
        FROM runs WHERE run_id = ?`)
    .get(identity.runId) as IndexedRunByRunId | null;
  if (existing) return { kind: "run", row: existing };

  const existingByCursor =
    identity.sourceIdentity !== undefined && fromOffset !== undefined
      ? (db
          .query(`SELECT run_id, jsonl_path, jsonl_bytes, jsonl_sha256, to_offset,
              chunk_count, captured_at, source_identity
              FROM runs WHERE source_identity = ? AND from_offset = ? LIMIT 1`)
          .get(identity.sourceIdentity, fromOffset) as IndexedRunByCursor | null)
      : null;
  if (existingByCursor) return { kind: "cursor", row: existingByCursor };

  if (
    identity.sourceIdentity !== undefined &&
    fromOffset !== undefined &&
    identity.toOffset !== undefined
  ) {
    const overlapping = db
      .query(`SELECT run_id FROM runs WHERE rowid = (
          SELECT rowid FROM runs
          WHERE source_identity = ? AND from_offset IS NOT NULL AND to_offset IS NOT NULL
            AND from_offset < ? AND to_offset > ? LIMIT 1
        )`)
      .get(identity.sourceIdentity, identity.toOffset, fromOffset) as { run_id: string } | null;
    if (overlapping) return { kind: "overlap", run_id: overlapping.run_id };
  }
  return { kind: "none" };
}

/**
 * Decide a capture's identity from the rows read for it. Pure apart from
 * `readIndexedBlob`, which loads an indexed blob only for a same-cursor row
 * with different bytes, to tell a related prefix from a conflict. It returns
 * null when that blob is gone. Throws SessionIndexConflictError on a conflict.
 */
export function decideSessionIndexIdentity(
  identity: SessionCaptureIdentity,
  rows: SessionIndexIdentityRows,
  blob: Uint8Array,
  readIndexedBlob: (path: string) => Uint8Array | null,
): SessionIndexIdentityDecision {
  if (rows.kind === "run") {
    const existing = rows.row;
    const sameRunIdentity =
      existing.jsonl_sha256 === identity.jsonlSha256 &&
      existing.jsonl_bytes === identity.jsonlBytes &&
      (identity.sourceIdentity === undefined ||
        (existing.source_identity === identity.sourceIdentity &&
          existing.from_offset === (identity.fromOffset ?? null) &&
          existing.to_offset === (identity.toOffset ?? null)));
    if (!sameRunIdentity) throw new SessionIndexConflictError(identity.runId);
    return {
      status: "already_indexed",
      matched: "run",
      run_id: identity.runId,
      chunk_count: existing.chunk_count,
      freshness_timestamp: existing.captured_at,
      source_identity: existing.source_identity,
      ...(existing.turn_count === undefined ? {} : { turn_count: existing.turn_count }),
    };
  }

  if (rows.kind === "cursor") {
    const existingByCursor = rows.row;
    const exactSegment =
      existingByCursor.jsonl_sha256 === identity.jsonlSha256 &&
      existingByCursor.jsonl_bytes === identity.jsonlBytes &&
      existingByCursor.to_offset === (identity.toOffset ?? null);
    let relatedPrefix = false;
    if (!exactSegment) {
      const indexedBlob = readIndexedBlob(existingByCursor.jsonl_path);
      if (indexedBlob) {
        relatedPrefix =
          (blob.length >= indexedBlob.length &&
            Buffer.compare(blob.subarray(0, indexedBlob.length), indexedBlob) === 0) ||
          (indexedBlob.length >= blob.length &&
            Buffer.compare(indexedBlob.subarray(0, blob.length), blob) === 0);
      }
    }
    if (!exactSegment && !relatedPrefix) {
      throw new SessionIndexConflictError(existingByCursor.run_id);
    }
    return {
      status: "already_indexed",
      matched: "cursor",
      run_id: existingByCursor.run_id,
      chunk_count: existingByCursor.chunk_count,
      freshness_timestamp: existingByCursor.captured_at,
      source_identity: existingByCursor.source_identity,
    };
  }

  // Different-start overlap: no exact-cursor row matched above, so any
  // range intersection means a segment that starts inside indexed bytes.
  // A well-behaved client cannot produce this; never store the same source
  // bytes twice. Reject loudly — raw JSONL on NAS stays durable.
  if (rows.kind === "overlap") throw new SessionIndexConflictError(rows.run_id);
  return { status: "new" };
}

/** Read an indexed blob for the prefix check; null when it no longer exists. */
export function readIndexedBlobIfPresent(path: string): Uint8Array | null {
  return existsSync(path) ? readFileSync(path) : null;
}

/** What a Run row needs; SessionCaptureAppendInput and DeferredCapture both fit. */
type RunRowInput = DeferredCapture;

/** Insert one Run with its chunks and FTS rows. Call inside the write transaction. */
function writeRun(
  db: Database,
  input: RunRowInput,
  turns: ReturnType<typeof extractTurns>,
  chunks: ReturnType<typeof chunkTurns>,
  phase_ms?: SessionIndexTimings,
): number {
  const sourceIdentity = input.sourceIdentity ?? `legacy-run:${input.runId}`;
  const endedAt = turns[turns.length - 1]?.started_at ?? input.startedAt;
  const insertStarted = performance.now();
  db.query(`INSERT INTO runs (
    run_id, user_id, machine_id, agent_runtime, conversation_id, parent_run_id,
    source_identity, prefix_group_identity, verdict, started_at, captured_at,
    ended_at, jsonl_path, jsonl_bytes, jsonl_sha256, turn_count, chunk_count,
    from_offset, to_offset, tags_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unique_tail', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    input.runId,
    input.userId,
    input.machineId,
    input.agentRuntime,
    input.conversationId ?? null,
    input.parentRunId ?? null,
    sourceIdentity,
    sourceIdentity,
    input.startedAt,
    input.capturedAt,
    endedAt,
    input.jsonlPath,
    input.jsonlBytes,
    input.jsonlSha256,
    turns.length,
    chunks.length,
    input.fromOffset ?? null,
    input.toOffset ?? null,
    JSON.stringify(input.tags ?? []),
  );
  if (phase_ms) phase_ms.run_insert_ms = performance.now() - insertStarted;
  const chunksStarted = performance.now();
  const insertChunk = db.prepare(`INSERT INTO chunks (
    chunk_id, run_id, chunk_idx, role, text, started_at, token_count
  ) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertFts = db.prepare("INSERT INTO chunk_fts(rowid, text) VALUES (?, ?)");
  let textBytes = 0;
  try {
    for (const chunk of chunks) {
      textBytes += Buffer.byteLength(chunk.text, "utf8");
      const inserted = insertChunk.run(
        `${input.runId}:${chunk.chunk_idx}`,
        input.runId,
        chunk.chunk_idx,
        chunk.role,
        chunk.text,
        chunk.started_at,
        chunk.token_count,
      );
      insertFts.run(inserted.lastInsertRowid, chunk.text);
    }
  } finally {
    // Cached db.query statements belong to the connection; these two do not.
    for (const statement of [insertChunk, insertFts]) {
      try {
        statement.finalize();
      } catch {
        /* A failed connection may have finalized it. */
      }
    }
  }
  if (phase_ms) phase_ms.chunks_fts_ms = performance.now() - chunksStarted;
  return textBytes;
}

/**
 * Index one deferred capture whose source is now known to be kept. Its own cwd is checked against the
 * current prefixes first. A missing or changed blob, or an identity conflict, leaves it deferred.
 */
function indexDeferredCapture(
  db: Database,
  capture: DeferredCapture,
  prefixes: readonly string[],
): DeferredOutcome {
  let blob: Uint8Array;
  try {
    blob = readFileSync(capture.jsonlPath);
    verifySessionCaptureBlob(capture, blob);
  } catch {
    return "stuck";
  }
  const entries = parseJsonl(Buffer.from(blob).toString("utf8"));
  if (firstExcludedCwd(harnessCwds(entries), prefixes)) return "excluded";
  let identity: SessionIndexIdentityDecision;
  try {
    identity = decideSessionIndexIdentity(
      capture,
      readSessionIndexIdentityRows(db, capture),
      blob,
      readIndexedBlobIfPresent,
    );
  } catch {
    return "stuck";
  }
  if (identity.status === "already_indexed") return "covered";
  const turns = extractTurns(entries, detectFormat(entries));
  writeRun(db, capture, turns, chunkTurns(turns));
  return "indexed";
}

/**
 * Append one durable capture to the compacted FTS index.
 *
 * The Run row, content rows, and FTS rows share one immediate transaction.
 * Replaying the same Run and digest is a no-op. A reused Run ID with different
 * bytes is a hard conflict.
 */
export function appendSessionCapture(input: SessionCaptureAppendInput): SessionCaptureAppendResult {
  const started = performance.now();
  if (!existsSync(input.databasePath)) {
    throw new Error(`session index not found: ${input.databasePath}`);
  }
  const phase_ms: SessionIndexTimings = {};
  const timed = <T>(phase: string, operation: () => T) =>
    measureIndexPhase(phase_ms, phase, operation);
  const busyTimeoutMs = input.busyTimeoutMs ?? 5_000;
  const db = timed("connection_ms", () =>
    acquireSessionIndexConnection(
      input.databasePath,
      busyTimeoutMs,
      phase_ms,
      input.onCursorIndexMissing,
    ),
  );
  let transactionOpen = false;
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    // As in legacy, slow blob I/O and parsing happen before the write lock.
    const blob = timed("blob_read_ms", () => {
      try {
        return readFileSync(input.capturePath);
      } catch (error) {
        throw new SessionCaptureBlobReadError(error);
      }
    });
    timed("blob_hash_ms", () => verifySessionCaptureBlob(input, blob));
    const exclusionOn = input.indexExclude !== false;
    const prefixes =
      input.indexExclude === false ? [] : (input.indexExclude ?? defaultIndexExclude());
    const { turns, chunks, format, cwds } = timed("analysis_ms", () => {
      const entries = parseJsonl(blob.toString("utf8"));
      const format = detectFormat(entries);
      const turns = extractTurns(entries, format);
      return {
        turns,
        chunks: chunkTurns(turns),
        format,
        cwds: prefixes.length > 0 ? harnessCwds(entries) : [],
      };
    });
    const analysis = { turn_count: turns.length, chunk_count: chunks.length, format };
    input.beforeWriteLock?.();
    timed("begin_ms", () => db.exec("BEGIN IMMEDIATE"));
    transactionOpen = true;
    const lockStart = performance.now();
    const commit = () => {
      commitSessionIndex(input.databasePath, db, input, phase_ms);
      phase_ms.write_lock_ms = performance.now() - lockStart;
    };
    // Decided under the write lock, so an exclusion recorded by another writer since analysis
    // (index-exclude-record, another segment of the source) is seen before anything is written.
    const exclusion = exclusionOn
      ? timed("index_exclude_ms", () => decideIndexExclusion(db, input, cwds, prefixes))
      : undefined;

    const sourceIdentity = input.sourceIdentity ?? `legacy-run:${input.runId}`;
    const identity = timed("dedupe_ms", () =>
      decideSessionIndexIdentity(
        input,
        readSessionIndexIdentityRows(db, input),
        blob,
        readIndexedBlobIfPresent,
      ),
    );
    if (identity.status === "already_indexed") {
      commit();
      transactionOpen = false;
      return {
        status: "already_indexed",
        run_id: identity.run_id,
        chunk_count: identity.chunk_count,
        turn_count: 0,
        text_bytes: 0,
        phase_ms,
        analysis,
        freshness_timestamp: identity.freshness_timestamp,
        source_identity: identity.source_identity,
        duration_ms: performance.now() - started,
        ...(exclusion ? { index_exclude: exclusion } : {}),
      };
    }

    // Settle this source's deferred captures once its decision is known; undefined when none.
    const settle = (decision: "excluded" | "kept"): DeferredResolution | undefined => {
      if (!exclusionOn || input.sourceIdentity === undefined || !exclusionSchemaPresent(db))
        return undefined;
      const resolved = timed("index_exclude_ms", () =>
        resolveDeferred(db, sourceIdentity, decision, (capture) =>
          indexDeferredCapture(db, capture, prefixes),
        ),
      );
      return resolved.indexed + resolved.excluded + resolved.stuck > 0 ? resolved : undefined;
    };

    if (exclusion?.decision === "excluded" || exclusion?.decision === "unknown") {
      // Archive yes, index no (yet): the blob stays where it is; record the skip, write no chunks.
      const verdict =
        exclusion.decision === "excluded" ? INDEX_EXCLUDED_VERDICT : INDEX_UNKNOWN_VERDICT;
      const recorded = timed("index_exclude_ms", () =>
        recordSkip(db, input, sourceIdentity, verdict),
      );
      if (recorded === "conflict") throw new SessionIndexConflictError(input.runId);
      const resolved = exclusion.decision === "excluded" ? settle("excluded") : undefined;
      commit();
      transactionOpen = false;
      return {
        status: exclusion.decision === "excluded" ? "index_excluded" : "index_unknown",
        run_id: input.runId,
        chunk_count: 0,
        turn_count: 0,
        text_bytes: 0,
        phase_ms,
        analysis,
        freshness_timestamp: input.capturedAt,
        source_identity: sourceIdentity,
        duration_ms: performance.now() - started,
        index_exclude: exclusion,
        ...(resolved ? { deferred_resolved: resolved } : {}),
      };
    }

    const textBytes = writeRun(db, input, turns, chunks, phase_ms);
    const resolved = settle("kept");
    commit();
    transactionOpen = false;
    return {
      status: "appended",
      run_id: input.runId,
      chunk_count: chunks.length,
      turn_count: turns.length,
      text_bytes: textBytes,
      phase_ms,
      analysis,
      freshness_timestamp: input.capturedAt,
      source_identity: sourceIdentity,
      duration_ms: performance.now() - started,
      ...(exclusion ? { index_exclude: exclusion } : {}),
      ...(resolved ? { deferred_resolved: resolved } : {}),
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Preserve original error. */
      }
    }
    if (!(error instanceof SessionIndexConflictError))
      dropSessionIndexConnection(input.databasePath);
    throw error;
  }
}

/** Run `operation` inside one immediate write transaction on the canonical connection. */
function withWriteTransaction<T>(databasePath: string, operation: (db: Database) => T): T {
  if (!existsSync(databasePath)) throw new Error(`session index not found: ${databasePath}`);
  const db = acquireSessionIndexConnection(databasePath, 5_000, {});
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation(db);
    commitSessionIndex(databasePath, db, {}, {});
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* Preserve original error. */
    }
    throw error;
  }
}

export interface DeferredReevaluation {
  sources: number;
  indexed: number;
  excluded: number;
  /** Captures still deferred: head unreadable, blob gone, or a conflict. */
  still_deferred: number;
}

/**
 * Re-decide every deferred source against the current prefixes and settle those whose head can now
 * be read. With no prefixes it refuses, unless `keepAll` says outright that every deferred capture
 * without a sticky row should be indexed: an unset setting never means "kept". Operator path:
 * `capture-intake index-reevaluate --db <sessions-db> [--keep-all]`.
 */
export function reevaluateDeferredIndex(
  databasePath: string,
  prefixes: readonly string[] = defaultIndexExclude(),
  options: { keepAll?: boolean } = {},
): DeferredReevaluation {
  if (prefixes.length === 0 && !options.keepAll)
    throw new Error(
      "index-reevaluate: no exclusion prefixes are set (SESSION_INDEX_EXCLUDE); refusing to index deferred captures without them. Set the prefixes, or pass --keep-all to index every deferred capture that has no index_excluded row",
    );
  return withWriteTransaction(databasePath, (db) => {
    const result: DeferredReevaluation = { sources: 0, indexed: 0, excluded: 0, still_deferred: 0 };
    for (const { source, fromOffset } of deferredSources(db)) {
      result.sources += 1;
      const decision = decideIndexExclusion(
        db,
        { databasePath, sourceIdentity: source, fromOffset },
        [],
        prefixes,
      );
      const verdict = decision?.decision ?? "kept";
      if (verdict === "unknown") {
        result.still_deferred += (
          db
            .query("SELECT count(*) AS n FROM index_deferred WHERE source_identity = ?")
            .get(source) as {
            n: number;
          }
        ).n;
        continue;
      }
      const settled = resolveDeferred(db, source, verdict, (capture) =>
        indexDeferredCapture(db, capture, prefixes),
      );
      result.indexed += settled.indexed;
      result.excluded += settled.excluded;
      result.still_deferred += settled.stuck;
    }
    return result;
  });
}

/**
 * Record sources as `index_excluded` from their existing runs, before a purge deletes them. Operator
 * path: `capture-intake index-exclude-record --db <sessions-db> [--source <id>] [--prefix <dir>]`.
 */
export function recordIndexExclusionsAt(
  databasePath: string,
  options: RecordExclusionsOptions,
  dryRun = false,
): RecordExclusionsResult {
  if (dryRun) {
    if (!existsSync(databasePath)) throw new Error(`session index not found: ${databasePath}`);
    const db = new Database(databasePath, { readonly: true, strict: true });
    try {
      return recordIndexExclusions(db, options, true);
    } finally {
      db.close(false);
    }
  }
  return withWriteTransaction(databasePath, (db) => recordIndexExclusions(db, options));
}
