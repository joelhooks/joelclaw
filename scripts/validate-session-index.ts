#!/usr/bin/env bun
import { Database } from "bun:sqlite";
/** Validate the compacted SQLite session index without mutating its inputs. */
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { chunkTurns, extractTurns, parseJsonl } from "../packages/memory/src/chunking";

interface ManifestRecord {
  run_id: string;
  keep: boolean;
  started_at: number;
  captured_at: number;
  jsonl_path: string;
  jsonl_bytes: number;
  jsonl_sha256: string;
}

interface Args {
  db: string;
  manifest: string;
  runStore: string;
  samples: number;
  queries: string[];
  probe: boolean;
}

const DEFAULT_QUERIES = ["Typesense Reboot Recovery", "run_chunks_dev", "ShitRat"];

function usage(): never {
  console.error(
    `Usage: bun scripts/validate-session-index.ts [options]\n\nOptions:\n  --db <path>          Session SQLite database\n  --manifest <path>    Manifest JSONL\n  --run-store <path>   Immutable Run store root\n  --samples <n>        Deterministic raw samples (default: 25)\n  --query <text>       Add an FTS/parity query\n`,
  );
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const base = join(homedir(), ".joelclaw");
  const args: Args = {
    db: join(base, "search", "sessions.db"),
    manifest: join(base, "analysis", "run-manifest-2026-07-19.jsonl"),
    runStore: join(base, "runs-dev"),
    samples: 25,
    queries: [],
    probe: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = () => argv[++i] ?? usage();
    if (arg === "--db") args.db = resolve(next());
    else if (arg === "--manifest") args.manifest = resolve(next());
    else if (arg === "--run-store") args.runStore = resolve(next());
    else if (arg === "--samples") args.samples = Number(next());
    else if (arg === "--query") args.queries.push(next());
    else if (arg === "--probe") args.probe = true;
    else if (arg === "--help" || arg === "-h") usage();
    else usage();
  }
  if (!Number.isSafeInteger(args.samples) || args.samples < 1) usage();
  if (args.queries.length === 0) args.queries = DEFAULT_QUERIES;
  return args;
}

function ftsExpression(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replaceAll('"', '""')}"`)
    .join(" AND ");
}

function openReadOnly(path: string): Database {
  // WAL readers may need to create the -shm file after reboot. readwrite opens
  // the existing database without creating it and allows that SQLite sidecar.
  return new Database(path, { readwrite: true, strict: true });
}

function querySqlite(
  db: Database,
  query: string,
  limit = 10,
): Array<{ run_id: string; chunk_idx: number; text: string }> {
  return db
    .query(`
    SELECT c.run_id, c.chunk_idx, c.text
    FROM chunk_fts f
    JOIN chunks c ON c.rowid = f.rowid
    WHERE chunk_fts MATCH $query
    ORDER BY bm25(chunk_fts), c.started_at DESC
    LIMIT $limit
  `)
    .all({ query: ftsExpression(query), limit }) as Array<{
    run_id: string;
    chunk_idx: number;
    text: string;
  }>;
}

function runProbe(args: Args): never {
  const processStart = performance.now();
  const openStart = performance.now();
  const db = openReadOnly(args.db);
  const opened = performance.now();
  const rows = querySqlite(db, args.queries[0]!, 1);
  const queried = performance.now();
  db.close(false);
  if (rows.length === 0) throw new Error(`probe query had no result: ${args.queries[0]}`);
  console.log(
    JSON.stringify({
      ok: true,
      query: args.queries[0],
      open_ms: opened - openStart,
      first_query_ms: queried - opened,
      process_to_first_query_ms: queried - processStart,
      run_id: rows[0]!.run_id,
    }),
  );
  process.exit(0);
}

// Fixed-seed generator keeps the validation sample reproducible.
function randomFactory(): () => number {
  let state = 0x5e55104;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function scanManifest(
  path: string,
  sampleCount: number,
): Promise<{
  samples: ManifestRecord[];
  kept: number;
  skipped: number;
  ids: ManifestIds;
}> {
  const samples: ManifestRecord[] = [];
  const ids: ManifestIds = { kept: [], skipped: [] };
  const random = randomFactory();
  let kept = 0;
  let skipped = 0;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const record = JSON.parse(line) as ManifestRecord;
    if (!record.keep) {
      skipped += 1;
      ids.skipped.push(record.run_id);
      continue;
    }
    kept += 1;
    ids.kept.push({
      run_id: record.run_id,
      started_at: record.started_at,
      captured_at: record.captured_at,
    });
    if (samples.length < sampleCount) samples.push(record);
    else {
      const index = Math.floor(random() * kept);
      if (index < sampleCount) samples[index] = record;
    }
  }
  if (kept === 0) throw new Error("manifest has no kept Runs");
  return { samples, kept, skipped, ids };
}

async function typesenseHealth(): Promise<{ green: boolean; status: number | null; body: string }> {
  try {
    const response = await fetch(`${process.env.TYPESENSE_URL ?? "http://localhost:8108"}/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    let ok = false;
    try {
      ok = (JSON.parse(body) as { ok?: boolean }).ok === true;
    } catch {
      /* body is recorded below */
    }
    return { green: response.ok && ok, status: response.status, body: body.slice(0, 200) };
  } catch (error) {
    return { green: false, status: null, body: String(error) };
  }
}

async function typesenseSearch(params: URLSearchParams): Promise<{
  found: number;
  runIds: string[];
  latestStartedAt?: number;
}> {
  const key = process.env.TYPESENSE_API_KEY;
  if (!key) throw new Error("TYPESENSE_API_KEY is required when Typesense health is green");
  const base = process.env.TYPESENSE_URL ?? "http://localhost:8108";
  const response = await fetch(`${base}/collections/run_chunks_dev/documents/search?${params}`, {
    headers: { "X-TYPESENSE-API-KEY": key },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw new Error(
      `Typesense query failed: ${response.status} ${(await response.text()).slice(0, 200)}`,
    );
  const body = (await response.json()) as {
    found?: number;
    hits?: Array<{ document?: { run_id?: string; started_at?: number } }>;
  };
  const hits = body.hits ?? [];
  return {
    found: body.found ?? hits.length,
    runIds: hits.map((hit) => hit.document?.run_id).filter((id): id is string => Boolean(id)),
    latestStartedAt: hits[0]?.document?.started_at,
  };
}

async function typesenseQuery(query: string): Promise<{ found: number; runIds: Set<string> }> {
  const result = await typesenseSearch(
    new URLSearchParams({
      q: query,
      query_by: "text",
      per_page: "100",
      include_fields: "run_id,started_at",
    }),
  );
  return { found: result.found, runIds: new Set(result.runIds) };
}

export interface SessionIndexCounts {
  runs: number;
  skipped: number;
  /** Self-covering index exclusion rows (`index_excluded`, `index_unknown`), not in the manifest. */
  exclusion_skips: number;
  chunks: number;
  fts_chunks: number;
  /** Skip rows whose covering Run is gone. Exclusion rows cover themselves and are not counted. */
  missing_covering_runs: number;
  divergent_siblings: number;
}

const EXCLUSION_VERDICT_LIST = ["index_excluded", "index_unknown"];
const EXCLUSION_VERDICTS = "('index_excluded', 'index_unknown')";

export function sessionIndexCounts(db: Database): SessionIndexCounts {
  return db
    .query(`SELECT
    (SELECT count(*) FROM runs) AS runs,
    (SELECT count(*) FROM skipped_runs) AS skipped,
    (SELECT count(*) FROM skipped_runs WHERE verdict IN ${EXCLUSION_VERDICTS}) AS exclusion_skips,
    (SELECT count(*) FROM chunks) AS chunks,
    (SELECT count(*) FROM chunk_fts) AS fts_chunks,
    (SELECT count(*) FROM skipped_runs s LEFT JOIN runs r ON r.run_id = s.covering_run_id
      WHERE r.run_id IS NULL AND s.verdict NOT IN ${EXCLUSION_VERDICTS}) AS missing_covering_runs,
    (SELECT count(*) FROM runs WHERE verdict = 'divergent_sibling') AS divergent_siblings
  `)
    .get() as SessionIndexCounts;
}

export interface ManifestIds {
  kept: Array<{ run_id: string; started_at: number; captured_at: number }>;
  skipped: string[];
}

export interface ManifestCoverage {
  failures: string[];
  /** Manifest run IDs stored as `index_excluded` rows instead of Runs or lineage skips. */
  excluded: Set<string>;
}

/**
 * Match the manifest against the database by run ID. Every kept record must be a Run or an
 * `index_excluded` row for that same run ID; every skipped record must have its skip row (lineage or
 * `index_excluded`). Exclusion rows for other IDs (purge markers, deferred `index_unknown` captures,
 * runs appended after the manifest) count for nothing, so they cannot hide a missing manifest run.
 * Lineage skips the manifest does not list are reported too.
 */
export function manifestCoverageFailures(db: Database, manifest: ManifestIds): ManifestCoverage {
  const runs = new Set(
    (db.query("SELECT run_id FROM runs").all() as Array<{ run_id: string }>).map((r) => r.run_id),
  );
  const skips = new Map(
    (
      db.query("SELECT run_id, verdict FROM skipped_runs").all() as Array<{
        run_id: string;
        verdict: string;
      }>
    ).map((row) => [row.run_id, row.verdict]),
  );
  const excluded = new Set<string>();
  const missingKept: string[] = [];
  for (const { run_id } of manifest.kept) {
    if (runs.has(run_id)) continue;
    if (skips.get(run_id) === "index_excluded") excluded.add(run_id);
    else missingKept.push(run_id);
  }
  const missingSkipped: string[] = [];
  for (const runId of manifest.skipped) {
    const verdict = skips.get(runId);
    if (verdict === undefined || verdict === "index_unknown") missingSkipped.push(runId);
    else if (verdict === "index_excluded") excluded.add(runId);
  }
  const listed = new Set(manifest.skipped);
  const extraLineage = [...skips]
    .filter(([runId, verdict]) => !EXCLUSION_VERDICT_LIST.includes(verdict) && !listed.has(runId))
    .map(([runId]) => runId);
  const failures: string[] = [];
  const few = (ids: string[]) => ids.slice(0, 5).join(", ");
  if (missingKept.length > 0)
    failures.push(`kept manifest Runs missing: ${missingKept.length} (${few(missingKept)})`);
  if (missingSkipped.length > 0)
    failures.push(
      `skipped manifest Runs missing: ${missingSkipped.length} (${few(missingSkipped)})`,
    );
  if (extraLineage.length > 0)
    failures.push(`lineage skips not in the manifest: ${extraLineage.length} (${few(extraLineage)})`);
  return { failures, excluded };
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  if (args.probe) runProbe(args);
  for (const path of [args.db, args.manifest, args.runStore]) {
    if (!existsSync(path)) throw new Error(`required path not found: ${path}`);
  }

  const failures: string[] = [];
  const db = openReadOnly(args.db);
  const integrity = db.query("PRAGMA integrity_check").get() as Record<string, string>;
  if (!Object.values(integrity).includes("ok"))
    failures.push(`integrity_check: ${JSON.stringify(integrity)}`);

  const manifest = await scanManifest(args.manifest, args.samples);
  const counts = sessionIndexCounts(db);
  const coverage = manifestCoverageFailures(db, manifest.ids);
  failures.push(...coverage.failures);
  // Excluded manifest runs have no chunks and are not Runs: leave them out of samples and recency.
  const indexedKept = manifest.ids.kept.filter((record) => !coverage.excluded.has(record.run_id));
  const latest = (key: "started_at" | "captured_at") =>
    indexedKept.reduce<(typeof indexedKept)[number] | undefined>(
      (best, record) => (!best || record[key] > best[key] ? record : best),
      undefined,
    );
  const manifestLatestStarted = latest("started_at");
  const manifestLatestCaptured = latest("captured_at");
  if (counts.chunks !== counts.fts_chunks)
    failures.push(`FTS count: chunks=${counts.chunks} fts=${counts.fts_chunks}`);
  if (counts.missing_covering_runs !== 0)
    failures.push(`skipped lineage has ${counts.missing_covering_runs} missing covering Runs`);

  let sampledChunks = 0;
  for (const record of manifest.samples) {
    if (coverage.excluded.has(record.run_id)) continue;
    const blob = readFileSync(join(args.runStore, record.jsonl_path));
    const turns = extractTurns(parseJsonl(blob.toString("utf8")));
    const expected = chunkTurns(turns);
    const actual = db
      .query(
        "SELECT chunk_idx, role, text, started_at, token_count FROM chunks WHERE run_id = ? ORDER BY chunk_idx",
      )
      .all(record.run_id) as Array<{
      chunk_idx: number;
      role: string;
      text: string;
      started_at: number;
      token_count: number;
    }>;
    if (actual.length !== expected.length) {
      failures.push(`sample ${record.run_id}: chunks db=${actual.length} raw=${expected.length}`);
      continue;
    }
    for (let i = 0; i < expected.length; i += 1) {
      const a = actual[i]!;
      const e = expected[i]!;
      if (
        a.chunk_idx !== e.chunk_idx ||
        a.role !== e.role ||
        a.text !== e.text ||
        a.started_at !== e.started_at ||
        a.token_count !== e.token_count
      ) {
        failures.push(
          `sample ${record.run_id}:${e.chunk_idx}: chunk differs from raw parser output`,
        );
        break;
      }
    }
    sampledChunks += expected.length;
  }

  const latestDb = db
    .query("SELECT run_id, started_at, captured_at FROM runs ORDER BY started_at DESC LIMIT 1")
    .get() as {
    run_id: string;
    started_at: number;
    captured_at: number;
  };
  const conversation = db
    .query(`SELECT conversation_id, count(*) AS runs, max(started_at) AS latest_started_at
      FROM runs
      WHERE conversation_id IS NOT NULL AND conversation_id != ''
      GROUP BY conversation_id
      HAVING count(*) >= 2
      ORDER BY latest_started_at DESC
      LIMIT 1`)
    .get() as { conversation_id: string; runs: number; latest_started_at: number } | null;
  const conversationRunIds = conversation
    ? new Set(
        (db.query("SELECT run_id FROM runs WHERE conversation_id = ?").all(conversation.conversation_id) as Array<{ run_id: string }>).map(
          (row) => row.run_id,
        ),
      )
    : new Set<string>();
  const latestCapturedDb = db
    .query("SELECT run_id, captured_at FROM runs ORDER BY captured_at DESC LIMIT 1")
    .get() as {
    run_id: string;
    captured_at: number;
  };
  if (manifestLatestStarted && latestDb.started_at < manifestLatestStarted.started_at) {
    failures.push(
      `latest started Run regressed: db=${latestDb.run_id} manifest=${manifestLatestStarted.run_id}`,
    );
  }
  if (manifestLatestCaptured && latestCapturedDb.captured_at < manifestLatestCaptured.captured_at) {
    failures.push(
      `latest captured Run regressed: db=${latestCapturedDb.run_id} manifest=${manifestLatestCaptured.run_id}`,
    );
  }

  const ftsResults: Record<string, { hits: number; run_ids: string[] }> = {};
  for (const query of args.queries) {
    const rows = querySqlite(db, query, 25);
    if (rows.length === 0) failures.push(`FTS query had no hits: ${query}`);
    ftsResults[query] = { hits: rows.length, run_ids: [...new Set(rows.map((row) => row.run_id))] };
  }
  db.close(false);

  const probeStarted = performance.now();
  const probeArgs = [
    "run",
    import.meta.path,
    "--probe",
    "--db",
    args.db,
    "--query",
    args.queries[0]!,
  ];
  const probe = Bun.spawnSync({
    cmd: [process.execPath, ...probeArgs],
    stdout: "pipe",
    stderr: "pipe",
  });
  const probeWallMs = performance.now() - probeStarted;
  if (probe.exitCode !== 0)
    failures.push(`restart probe failed: ${probe.stderr.toString().slice(0, 500)}`);
  let restartProbe: Record<string, unknown> = { wall_ms: probeWallMs };
  if (probe.exitCode === 0)
    restartProbe = { ...JSON.parse(probe.stdout.toString()), wall_ms: probeWallMs };

  const fallbackQuery = args.queries.find((query) => !query.includes(" ")) ?? args.queries[0]!;
  const fallbackStarted = performance.now();
  const fallback = Bun.spawnSync({
    cmd: [
      "rg",
      "--files-with-matches",
      "--fixed-strings",
      "--max-count",
      "1",
      "--glob",
      "*.jsonl",
      fallbackQuery,
      args.runStore,
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  const fallbackMs = performance.now() - fallbackStarted;
  const fallbackPaths = fallback.stdout.toString().trim().split("\n").filter(Boolean);
  if (fallback.exitCode !== 0 || fallbackPaths.length === 0) {
    failures.push(
      `raw ripgrep fallback failed (${fallback.exitCode}): ${fallback.stderr.toString().slice(0, 300)}`,
    );
  }

  const health = await typesenseHealth();
  const typesenseParity: Record<string, unknown> = {
    status: health.status,
    health: health.body,
    skipped: !health.green,
  };
  if (health.green) {
    const parity: Record<string, {
      sqlite_top_runs: number;
      typesense_found_chunks: number;
      typesense_top_runs: number;
      top_run_overlap: number;
      sqlite_only_top_runs: string[];
      typesense_only_top_runs: string[];
    }> = {};
    for (const query of args.queries) {
      const sqliteIds = new Set(ftsResults[query]!.run_ids);
      const typesenseResult = await typesenseQuery(query);
      const typesenseIds = typesenseResult.runIds;
      const overlapIds = [...sqliteIds].filter((id) => typesenseIds.has(id));
      parity[query] = {
        sqlite_top_runs: sqliteIds.size,
        typesense_found_chunks: typesenseResult.found,
        typesense_top_runs: typesenseIds.size,
        top_run_overlap: overlapIds.length,
        sqlite_only_top_runs: [...sqliteIds].filter((id) => !typesenseIds.has(id)),
        typesense_only_top_runs: [...typesenseIds].filter((id) => !sqliteIds.has(id)).slice(0, 25),
      };
    }

    const latestTypesense = await typesenseSearch(
      new URLSearchParams({
        q: "*",
        query_by: "text",
        per_page: "1",
        sort_by: "started_at:desc",
        include_fields: "run_id,started_at",
      }),
    );
    const conversationTypesense = conversation
      ? await typesenseSearch(
          new URLSearchParams({
            q: "*",
            query_by: "text",
            filter_by: `conversation_id:=\`${conversation.conversation_id.replaceAll("`", "\\`")}\``,
            per_page: "250",
            include_fields: "run_id,started_at",
          }),
        )
      : null;
    const conversationTypesenseIds = new Set(conversationTypesense?.runIds ?? []);
    const conversationOverlap = [...conversationRunIds].filter((id) => conversationTypesenseIds.has(id));

    typesenseParity.skipped = false;
    typesenseParity.collection_chunks = latestTypesense.found;
    typesenseParity.sqlite_chunks = counts.chunks;
    typesenseParity.redundant_chunk_delta = latestTypesense.found - counts.chunks;
    typesenseParity.latest = {
      sqlite: latestDb,
      typesense: {
        run_id: latestTypesense.runIds[0] ?? null,
        started_at: latestTypesense.latestStartedAt ?? null,
      },
      started_at_delta_ms:
        typeof latestTypesense.latestStartedAt === "number"
          ? latestTypesense.latestStartedAt - latestDb.started_at
          : null,
    };
    typesenseParity.conversation = conversation
      ? {
          conversation_id: conversation.conversation_id,
          sqlite_runs: conversationRunIds.size,
          typesense_found_chunks: conversationTypesense?.found ?? 0,
          typesense_runs: conversationTypesenseIds.size,
          run_overlap: conversationOverlap.length,
          sqlite_only_runs: [...conversationRunIds]
            .filter((id) => !conversationTypesenseIds.has(id))
            .slice(0, 25),
          sqlite_only_run_count: [...conversationRunIds].filter(
            (id) => !conversationTypesenseIds.has(id),
          ).length,
          typesense_only_runs: [...conversationTypesenseIds]
            .filter((id) => !conversationRunIds.has(id))
            .slice(0, 25),
        }
      : { skipped: "no multi-Run conversation in SQLite" };
    typesenseParity.queries = parity;
  }

  const report = {
    ok: failures.length === 0,
    database: args.db,
    database_bytes: Bun.file(args.db).size,
    counts,
    manifest: {
      kept: manifest.kept,
      skipped: manifest.skipped,
      index_excluded: coverage.excluded.size,
      appended_after_manifest: counts.runs - (manifest.kept - coverage.excluded.size),
    },
    raw_samples: { runs: manifest.samples.length, chunks: sampledChunks },
    latest: { started: latestDb, captured: latestCapturedDb },
    fts: ftsResults,
    raw_ripgrep_fallback: {
      query: fallbackQuery,
      matches: fallbackPaths.length,
      first_path: fallbackPaths[0] ?? null,
      duration_ms: fallbackMs,
    },
    restart_probe: restartProbe,
    typesense_parity: typesenseParity,
    failures,
  };
  console.log(JSON.stringify(report, null, 2));
  if (failures.length > 0) process.exitCode = 1;
}

if (import.meta.main) await main();
