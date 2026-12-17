#!/usr/bin/env bun
import { Database } from "bun:sqlite";
/**
 * Build the compacted SQLite FTS5 session index from the proven Run manifest.
 *
 * The Run store is immutable input. The builder writes a new database beside
 * the target, verifies every kept blob against the manifest, then renames the
 * completed database into place.
 *
 * Index exclusion (`--exclude <dir>`, repeatable, or SESSION_INDEX_EXCLUDE): a pre-pass reads every
 * kept blob and marks its source and prefix group excluded when any harness cwd in it sits under a
 * prefix. Every record of a marked source or group, kept or skipped, is then written as a
 * self-covering `skipped_runs` row with verdict `index_excluded` and no chunks, the same shape the
 * appender writes, so the appender treats those sources as sticky-excluded afterwards. Manifest
 * records are whole files, so a record with no harness cwd is kept.
 *
 * A rebuild must not undo exclusions recorded in the database it replaces (sticky sources, purge
 * markers). `--carry-from <old sessions.db>` carries every `index_excluded` row forward: its source
 * is excluded in the new build, and rows the manifest does not cover (markers, runs appended after
 * the manifest) are copied as they are. With exclusion configured, or when the output being replaced
 * holds `index_excluded` rows, the builder refuses to run without `--carry-from` or an explicit
 * `--no-carry`. Deferred `index_unknown` captures are not carried: like any capture appended after
 * the manifest, a rebuild does not have them.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  chunkTurns,
  detectFormat,
  extractTurns,
  parseJsonl,
} from "../packages/memory/src/chunking";
import {
  firstExcludedCwd,
  harnessCwds,
  parseIndexExclude,
} from "../packages/memory/src/index-exclude";
import {
  INDEX_EXCLUDED_VERDICT,
  SKIPPED_SOURCE_INDEX,
} from "../packages/memory/src/index-exclusion";

interface ManifestRecord {
  run_id: string;
  user_id: string;
  machine_id: string;
  agent_runtime: string;
  conversation_id: string | null;
  parent_run_id: string | null;
  source_identity: string;
  prefix_group_identity: string;
  jsonl_bytes: number;
  jsonl_sha256: string;
  verdict: "exact_duplicate" | "strict_prefix" | "unique_tail" | "divergent_sibling";
  keep: boolean;
  started_at: number;
  captured_at: number;
  jsonl_path: string;
  covering_run_id?: string;
}

interface Args {
  manifest: string;
  runStore: string;
  output: string;
  force: boolean;
  limit: number;
  exclude: string[];
  carryFrom?: string;
  noCarry: boolean;
}

function usage(): never {
  console.error(
    `Usage: bun scripts/build-session-index.ts [options]\n\nOptions:\n  --manifest <path>   Manifest JSONL\n  --run-store <path>  Immutable Run store root\n  --output <path>     SQLite target (default: ~/.joelclaw/search/sessions.db)\n  --limit <n>         Build only first n manifest records for testing\n  --exclude <dir>     Archive but do not index sessions under this cwd (repeatable;\n                      default SESSION_INDEX_EXCLUDE)\n  --carry-from <db>   Carry index_excluded rows forward from the database being replaced\n  --no-carry          Build without carrying exclusions (refused otherwise when they apply)\n  --force             Replace an existing output/temp database\n`,
  );
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const base = join(homedir(), ".joelclaw");
  const args: Args = {
    manifest: join(base, "analysis", "run-manifest-2026-07-19.jsonl"),
    runStore: join(base, "runs-dev"),
    output: join(base, "search", "sessions.db"),
    force: false,
    limit: 0,
    exclude: [],
    noCarry: false,
  };
  const excludeFlags: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = () => argv[++i] ?? usage();
    if (arg === "--manifest") args.manifest = resolve(next());
    else if (arg === "--run-store") args.runStore = resolve(next());
    else if (arg === "--output") args.output = resolve(next());
    else if (arg === "--limit") args.limit = Number(next());
    else if (arg === "--exclude") excludeFlags.push(next());
    else if (arg === "--carry-from") args.carryFrom = resolve(next());
    else if (arg === "--no-carry") args.noCarry = true;
    else if (arg === "--force") args.force = true;
    else if (arg === "--help" || arg === "-h") usage();
    else usage();
  }
  if (!Number.isSafeInteger(args.limit) || args.limit < 0) usage();
  const exclude = parseIndexExclude(
    excludeFlags.length > 0 ? excludeFlags.join(",") : process.env.SESSION_INDEX_EXCLUDE,
  );
  if (exclude.ignored.length > 0)
    throw new Error(`index exclusion prefixes must be absolute: ${exclude.ignored.join(", ")}`);
  args.exclude = [...exclude.prefixes];
  if (args.carryFrom && args.noCarry) usage();
  return args;
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function createSchema(db: Database): void {
  db.exec(`
    PRAGMA journal_mode = OFF;
    PRAGMA synchronous = OFF;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -262144;
    PRAGMA foreign_keys = ON;

    CREATE TABLE build_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      machine_id TEXT NOT NULL,
      agent_runtime TEXT NOT NULL,
      conversation_id TEXT,
      parent_run_id TEXT,
      source_identity TEXT NOT NULL,
      prefix_group_identity TEXT NOT NULL,
      verdict TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      captured_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      jsonl_path TEXT NOT NULL,
      jsonl_bytes INTEGER NOT NULL,
      jsonl_sha256 TEXT NOT NULL,
      turn_count INTEGER NOT NULL,
      chunk_count INTEGER NOT NULL,
      from_offset INTEGER,
      to_offset INTEGER,
      tags_json TEXT NOT NULL DEFAULT '[]'
    ) STRICT;

    CREATE TABLE skipped_runs (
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
    ) STRICT;

    CREATE TABLE chunks (
      rowid INTEGER PRIMARY KEY,
      chunk_id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      chunk_idx INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      token_count INTEGER NOT NULL,
      UNIQUE(run_id, chunk_idx)
    ) STRICT;

    CREATE VIRTUAL TABLE chunk_fts USING fts5(
      text,
      content='chunks',
      content_rowid='rowid',
      tokenize='unicode61'
    );
  `);
}

async function* manifestRecords(path: string, limit: number): AsyncGenerator<ManifestRecord> {
  let records = 0;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    yield JSON.parse(line) as ManifestRecord;
    records += 1;
    if (limit > 0 && records >= limit) break;
  }
}

/**
 * Keys of what to exclude: `source:` and `group:` for any kept blob whose harness cwd sits under a
 * prefix, and `run:` for every kept run of those sources and groups, so a skipped record covered by an
 * excluded run is excluded with it instead of pointing at a run that is not there.
 */
async function excludedGroups(args: Args, carried: readonly SkippedRow[]): Promise<Set<string>> {
  const excluded = new Set<string>(carried.map((row) => `source:${row.source_identity}`));
  if (excluded.size === 0 && args.exclude.length === 0) return excluded;
  const kept: Array<[string, string, string]> = [];
  for await (const record of manifestRecords(args.manifest, args.limit)) {
    if (!record.keep) continue;
    kept.push([record.run_id, record.source_identity, record.prefix_group_identity]);
    if (args.exclude.length === 0) continue;
    const blob = readFileSync(join(args.runStore, record.jsonl_path));
    if (firstExcludedCwd(harnessCwds(parseJsonl(blob.toString("utf8"))), args.exclude)) {
      excluded.add(`source:${record.source_identity}`);
      excluded.add(`group:${record.prefix_group_identity}`);
    }
  }
  for (const [runId, source, group] of kept)
    if (excluded.has(`source:${source}`) || excluded.has(`group:${group}`))
      excluded.add(`run:${runId}`);
  return excluded;
}

interface SkippedRow {
  run_id: string;
  covering_run_id: string;
  source_identity: string;
  prefix_group_identity: string;
  verdict: string;
  started_at: number;
  captured_at: number;
  jsonl_path: string;
  jsonl_bytes: number;
  jsonl_sha256: string;
}

/** The `index_excluded` rows of an existing database; empty when it has none. */
function exclusionRows(path: string): SkippedRow[] {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    const table = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skipped_runs'")
      .get();
    if (!table) return [];
    return db
      .query(`SELECT * FROM skipped_runs WHERE verdict = '${INDEX_EXCLUDED_VERDICT}'`)
      .all() as SkippedRow[];
  } finally {
    db.close(false);
  }
}

/** Exclusions the build must carry, or a refusal when they would be dropped silently. */
function carriedExclusions(args: Args): SkippedRow[] {
  if (args.carryFrom) {
    if (!existsSync(args.carryFrom)) throw new Error(`--carry-from not found: ${args.carryFrom}`);
    return exclusionRows(args.carryFrom);
  }
  if (args.noCarry) return [];
  const replaced = existsSync(args.output) ? exclusionRows(args.output).length : 0;
  if (args.exclude.length > 0 || replaced > 0)
    throw new Error(
      `refusing to build: ${
        replaced > 0
          ? `${args.output} holds ${replaced} index_excluded rows`
          : "index exclusion is configured"
      } and no --carry-from was given. Pass --carry-from <the sessions.db being replaced> to keep its exclusions, or --no-carry to drop them`,
    );
  return [];
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const temp = `${args.output}.building`;
  if (!existsSync(args.manifest)) throw new Error(`manifest not found: ${args.manifest}`);
  if (!existsSync(args.runStore)) throw new Error(`Run store not found: ${args.runStore}`);
  if ((existsSync(args.output) || existsSync(temp)) && !args.force) {
    throw new Error(`output or temp exists; use --force: ${args.output}`);
  }
  if (args.force) rmSync(temp, { force: true });
  mkdirSync(dirname(args.output), { recursive: true });

  const started = performance.now();
  const carried = carriedExclusions(args);
  const excluded = await excludedGroups(args, carried);
  const db = new Database(temp, { create: true, strict: true });
  createSchema(db);

  const insertRun = db.prepare(`INSERT INTO runs (
    run_id, user_id, machine_id, agent_runtime, conversation_id,
    parent_run_id, source_identity, prefix_group_identity, verdict,
    started_at, captured_at, ended_at, jsonl_path, jsonl_bytes,
    jsonl_sha256, turn_count, chunk_count, from_offset, to_offset, tags_json
  ) VALUES (
    $run_id, $user_id, $machine_id, $agent_runtime, $conversation_id,
    $parent_run_id, $source_identity, $prefix_group_identity, $verdict,
    $started_at, $captured_at, $ended_at, $jsonl_path, $jsonl_bytes,
    $jsonl_sha256, $turn_count, $chunk_count, NULL, NULL, '[]'
  )`);
  const insertSkipped = db.prepare(`INSERT INTO skipped_runs VALUES (
    $run_id, $covering_run_id, $source_identity, $prefix_group_identity,
    $verdict, $started_at, $captured_at, $jsonl_path, $jsonl_bytes, $jsonl_sha256
  )`);
  const insertChunk = db.prepare(`INSERT INTO chunks (
    chunk_id, run_id, chunk_idx, role, text, started_at, token_count
  ) VALUES ($chunk_id, $run_id, $chunk_idx, $role, $text, $started_at, $token_count)`);
  const insertFts = db.prepare("INSERT INTO chunk_fts(rowid, text) VALUES (?, ?)");

  let records = 0;
  let kept = 0;
  let skipped = 0;
  let indexExcluded = 0;
  let chunks = 0;
  let bytes = 0;
  let transactionOpen = false;
  const begin = () => {
    if (!transactionOpen) {
      db.exec("BEGIN");
      transactionOpen = true;
    }
  };
  const commit = () => {
    if (transactionOpen) {
      db.exec("COMMIT");
      transactionOpen = false;
    }
  };

  try {
    begin();
    for await (const record of manifestRecords(args.manifest, args.limit)) {
      records += 1;
      if (
        excluded.has(`source:${record.source_identity}`) ||
        excluded.has(`group:${record.prefix_group_identity}`) ||
        (!record.keep && excluded.has(`run:${record.covering_run_id}`))
      ) {
        insertSkipped.run({
          run_id: record.run_id,
          covering_run_id: record.run_id,
          source_identity: record.source_identity,
          prefix_group_identity: record.prefix_group_identity,
          verdict: INDEX_EXCLUDED_VERDICT,
          started_at: record.started_at,
          captured_at: record.captured_at,
          jsonl_path: record.jsonl_path,
          jsonl_bytes: record.jsonl_bytes,
          jsonl_sha256: record.jsonl_sha256,
        });
        indexExcluded += 1;
      } else if (!record.keep) {
        if (!record.covering_run_id)
          throw new Error(`skipped Run lacks covering_run_id: ${record.run_id}`);
        insertSkipped.run({
          run_id: record.run_id,
          covering_run_id: record.covering_run_id,
          source_identity: record.source_identity,
          prefix_group_identity: record.prefix_group_identity,
          verdict: record.verdict,
          started_at: record.started_at,
          captured_at: record.captured_at,
          jsonl_path: record.jsonl_path,
          jsonl_bytes: record.jsonl_bytes,
          jsonl_sha256: record.jsonl_sha256,
        });
        skipped += 1;
      } else {
        const path = join(args.runStore, record.jsonl_path);
        const blob = readFileSync(path);
        if (blob.length !== record.jsonl_bytes) {
          throw new Error(
            `byte mismatch for ${record.run_id}: manifest=${record.jsonl_bytes} disk=${blob.length}`,
          );
        }
        const digest = sha256(blob);
        if (digest !== record.jsonl_sha256) {
          throw new Error(
            `SHA-256 mismatch for ${record.run_id}: manifest=${record.jsonl_sha256} disk=${digest}`,
          );
        }
        const rawEntries = parseJsonl(blob.toString("utf8"));
        const turns = extractTurns(rawEntries, detectFormat(rawEntries));
        const candidates = chunkTurns(turns);
        const endedAt = turns[turns.length - 1]?.started_at ?? record.started_at;
        insertRun.run({
          run_id: record.run_id,
          user_id: record.user_id,
          machine_id: record.machine_id,
          agent_runtime: record.agent_runtime,
          conversation_id: record.conversation_id,
          parent_run_id: record.parent_run_id,
          source_identity: record.source_identity,
          prefix_group_identity: record.prefix_group_identity,
          verdict: record.verdict,
          started_at: record.started_at,
          captured_at: record.captured_at,
          ended_at: endedAt,
          jsonl_path: record.jsonl_path,
          jsonl_bytes: record.jsonl_bytes,
          jsonl_sha256: record.jsonl_sha256,
          turn_count: turns.length,
          chunk_count: candidates.length,
        });
        for (const candidate of candidates) {
          const result = insertChunk.run({
            chunk_id: `${record.run_id}:${candidate.chunk_idx}`,
            run_id: record.run_id,
            chunk_idx: candidate.chunk_idx,
            role: candidate.role,
            text: candidate.text,
            started_at: candidate.started_at,
            token_count: candidate.token_count,
          });
          insertFts.run(result.lastInsertRowid, candidate.text);
        }
        kept += 1;
        chunks += candidates.length;
        bytes += blob.length;
      }

      if (records % 250 === 0) {
        commit();
        begin();
      }
      if (records % 5000 === 0) {
        console.log(
          JSON.stringify({
            phase: "progress",
            records,
            kept,
            skipped,
            chunks,
            bytes,
            elapsed_ms: Math.round(performance.now() - started),
          }),
        );
      }
    }
    commit();
    // Carried rows the manifest did not cover (purge markers, runs appended after the manifest).
    let carriedRows = 0;
    db.transaction(() => {
      const carry = db.prepare(`INSERT OR IGNORE INTO skipped_runs VALUES (
        $run_id, $covering_run_id, $source_identity, $prefix_group_identity,
        $verdict, $started_at, $captured_at, $jsonl_path, $jsonl_bytes, $jsonl_sha256
      )`);
      for (const row of carried) {
        if (db.query("SELECT 1 FROM runs WHERE run_id = ?").get(row.run_id)) continue;
        carriedRows += carry.run({ ...row }).changes;
      }
    })();

    db.exec(`
      CREATE INDEX chunks_run_id_idx ON chunks(run_id);
      CREATE INDEX chunks_started_at_idx ON chunks(started_at DESC);
      CREATE INDEX runs_conversation_id_idx ON runs(conversation_id);
      CREATE INDEX runs_started_at_idx ON runs(started_at DESC);
      CREATE INDEX skipped_covering_run_id_idx ON skipped_runs(covering_run_id);
    `);
    // The appender checks sticky exclusion only when this index exists.
    if (indexExcluded + carriedRows > 0)
      db.exec(`CREATE INDEX ${SKIPPED_SOURCE_INDEX} ON skipped_runs(source_identity)`);
    db.exec("PRAGMA optimize");
    const manifestBytes = readFileSync(args.manifest);
    const metadata = db.prepare("INSERT INTO build_metadata(key, value) VALUES (?, ?)");
    const builtAt = new Date().toISOString();
    db.transaction(() => {
      for (const [key, value] of Object.entries({
        schema_version: "1",
        built_at: builtAt,
        manifest_path: args.manifest,
        manifest_sha256: sha256(manifestBytes),
        run_store: args.runStore,
        parser: "packages/memory/src/chunking.ts",
        records: String(records),
        kept_runs: String(kept),
        skipped_runs: String(skipped),
        index_excluded_runs: String(indexExcluded),
        index_exclude: JSON.stringify(args.exclude),
        carry_from: args.carryFrom ?? (args.noCarry ? "none" : ""),
        index_excluded_carried: String(carriedRows),
        chunks: String(chunks),
        indexed_jsonl_bytes: String(bytes),
        complete_manifest: String(args.limit === 0),
      }))
        metadata.run(key, value);
    })();
    const integrity = db.query("PRAGMA integrity_check").get() as Record<string, string>;
    if (!Object.values(integrity).includes("ok"))
      throw new Error(`integrity_check failed: ${JSON.stringify(integrity)}`);
    const journalMode = db.query("PRAGMA journal_mode = WAL").get() as { journal_mode?: string };
    if (journalMode.journal_mode !== "wal") {
      throw new Error(`failed to enable WAL: ${JSON.stringify(journalMode)}`);
    }
    db.close(false);
    renameSync(temp, args.output);
    console.log(
      JSON.stringify({
        phase: "done",
        output: args.output,
        records,
        kept,
        skipped,
        index_excluded: indexExcluded,
        index_excluded_carried: carriedRows,
        chunks,
        bytes,
        database_bytes: Bun.file(args.output).size,
        duration_ms: Math.round(performance.now() - started),
        manifest_sha256: sha256(manifestBytes),
        built_at: builtAt,
      }),
    );
  } catch (error) {
    if (transactionOpen) db.exec("ROLLBACK");
    db.close(false);
    throw error;
  }
}

await main();
