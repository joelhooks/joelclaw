import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendSessionCapture,
  closeSessionIndexConnections,
  recordIndexExclusionsAt,
} from "../packages/memory/src";
import { manifestCoverageFailures, sessionIndexCounts } from "./validate-session-index";

const SECURE = "/home/test/Code/protected-desk";
const OTHER = "/home/test/Code/ordinary";
const BUILDER = join(import.meta.dir, "build-session-index.ts");
const VALIDATOR = join(import.meta.dir, "validate-session-index.ts");

const roots: string[] = [];
afterEach(() => {
  closeSessionIndexConnections();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function entry(cwd: string | undefined, content: string, minute: number): string {
  return JSON.stringify({
    type: "user",
    ...(cwd ? { cwd } : {}),
    timestamp: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`,
    message: { role: "user", content },
  });
}

interface FixtureRun {
  id: string;
  group: string;
  body: string;
  keep: boolean;
  covering?: string;
}

/** A tiny manifest and Run store: a protected group (kept run plus a strict prefix), an ordinary one, a no-cwd one. */
function fixture(): { root: string; manifest: string; runStore: string; output: string } {
  const root = mkdtempSync(join(tmpdir(), "build-session-index-"));
  roots.push(root);
  const runStore = join(root, "runs");
  mkdirSync(runStore);
  const secureFull = `${entry(SECURE, "desk secret plans", 0)}\n${entry(SECURE, "more desk", 1)}\n`;
  const runs: FixtureRun[] = [
    {
      id: "desk-prefix",
      group: "g-desk",
      body: `${entry(SECURE, "desk secret plans", 0)}\n`,
      keep: false,
      covering: "desk-full",
    },
    { id: "desk-full", group: "g-desk", body: secureFull, keep: true },
    { id: "plain", group: "g-plain", body: `${entry(OTHER, "ordinary work", 2)}\n`, keep: true },
    {
      id: "nocwd",
      group: "g-none",
      body: `${entry(undefined, "legacy capture", 3)}\n`,
      keep: true,
    },
  ];
  const lines = runs.map((run) => {
    const path = `${run.id}.jsonl`;
    writeFileSync(join(runStore, path), run.body);
    return JSON.stringify({
      run_id: run.id,
      user_id: "u",
      machine_id: "m",
      agent_runtime: "claude",
      conversation_id: null,
      parent_run_id: null,
      source_identity: `src-${run.id}`,
      prefix_group_identity: run.group,
      jsonl_bytes: Buffer.byteLength(run.body),
      jsonl_sha256: sha256(run.body),
      verdict: run.keep ? "unique_tail" : "strict_prefix",
      keep: run.keep,
      started_at: 1,
      captured_at: 2,
      jsonl_path: path,
      ...(run.covering ? { covering_run_id: run.covering } : {}),
    });
  });
  const manifest = join(root, "manifest.jsonl");
  writeFileSync(manifest, `${lines.join("\n")}\n`);
  return { root, manifest, runStore, output: join(root, "sessions.db") };
}

function build(f: ReturnType<typeof fixture>, extra: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      BUILDER,
      "--manifest",
      f.manifest,
      "--run-store",
      f.runStore,
      "--output",
      f.output,
      ...extra,
    ],
    env: { PATH: process.env.PATH ?? "", HOME: f.root, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!);
}

/** Append a later, headerless segment of `source` through the appender, with no prefixes set. */
function laterSegment(f: { output: string; runStore: string }, source: string, runId: string) {
  const tail = `${entry(undefined, "a later segment", 4)}\n`;
  const path = join(f.runStore, `${runId}.jsonl`);
  writeFileSync(path, tail);
  return appendSessionCapture({
    databasePath: f.output,
    capturePath: path,
    runId,
    userId: "u",
    machineId: "m",
    agentRuntime: "claude",
    sourceIdentity: source,
    fromOffset: 500,
    toOffset: 500 + Buffer.byteLength(tail),
    startedAt: 3,
    capturedAt: 4,
    jsonlPath: path,
    jsonlBytes: Buffer.byteLength(tail),
    jsonlSha256: sha256(tail),
    indexExclude: [],
  });
}

function rows(path: string, sql: string): unknown[] {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    return db.query(sql).all();
  } finally {
    db.close(false);
  }
}

describe("build-session-index index exclusion", () => {
  test("without a setting every kept run is indexed, as before", () => {
    const f = fixture();
    expect(build(f, [])).toMatchObject({ kept: 3, skipped: 1, index_excluded: 0 });
    expect(
      rows(f.output, "SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH 'desk'"),
    ).toEqual([{ n: 2 }]);
  });

  test("--exclude archives the protected group as self-covering index_excluded rows with no chunks", () => {
    const f = fixture();
    expect(build(f, ["--exclude", SECURE, "--no-carry"])).toMatchObject({
      kept: 2,
      skipped: 0,
      index_excluded: 2,
    });
    expect(rows(f.output, "SELECT run_id FROM runs ORDER BY run_id")).toEqual([
      { run_id: "nocwd" },
      { run_id: "plain" },
    ]);
    expect(
      rows(f.output, "SELECT run_id, covering_run_id, verdict FROM skipped_runs ORDER BY run_id"),
    ).toEqual([
      { run_id: "desk-full", covering_run_id: "desk-full", verdict: "index_excluded" },
      { run_id: "desk-prefix", covering_run_id: "desk-prefix", verdict: "index_excluded" },
    ]);
    expect(
      rows(f.output, "SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH 'desk'"),
    ).toEqual([{ n: 0 }]);
    expect(
      rows(f.output, "SELECT value FROM build_metadata WHERE key = 'index_excluded_runs'"),
    ).toEqual([{ value: "2" }]);
  });

  test("SESSION_INDEX_EXCLUDE configures it too, and the appender then treats the source as sticky", () => {
    const f = fixture();
    build(f, ["--no-carry"], { SESSION_INDEX_EXCLUDE: SECURE });
    expect(
      rows(
        f.output,
        "SELECT name FROM sqlite_master WHERE name = 'skipped_runs_source_identity_idx'",
      ),
    ).toHaveLength(1);
    expect(laterSegment(f, "src-desk-full", "desk-tail")).toMatchObject({
      status: "index_excluded",
      index_exclude: { via: "sticky" },
    });
  });

  test("a relative prefix is refused", () => {
    const f = fixture();
    expect(() => build(f, ["--exclude", "Code/protected-desk", "--no-carry"])).toThrow(
      "must be absolute",
    );
  });
});

describe("build-session-index carries exclusions forward", () => {
  test("refuses with exclusion configured and no --carry-from or --no-carry", () => {
    const f = fixture();
    expect(() => build(f, ["--exclude", SECURE])).toThrow(/no --carry-from was given/);
    expect(() => build(f, [], { SESSION_INDEX_EXCLUDE: SECURE })).toThrow(
      /no --carry-from was given/,
    );
  });

  test("refuses to replace a database holding index_excluded rows without carrying them", () => {
    const f = fixture();
    build(f, []);
    recordIndexExclusionsAt(f.output, { sources: ["src-plain"] });
    closeSessionIndexConnections();
    expect(() => build(f, ["--force"])).toThrow(/holds 1 index_excluded rows/);
  });

  for (const sameFile of [false, true]) {
    test(`record, purge, rebuild${sameFile ? " in place" : ""}: the source stays excluded`, () => {
      const f = fixture();
      build(f, []);
      // Before a purge: record the ordinary-looking source and a source with no runs left.
      recordIndexExclusionsAt(f.output, { sources: ["src-plain", "src-gone"] });
      const db = new Database(f.output, { strict: true });
      db.exec("PRAGMA foreign_keys = ON");
      db.exec(
        "DELETE FROM chunk_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE run_id = 'plain')",
      );
      db.exec("DELETE FROM runs WHERE run_id = 'plain'");
      db.close(false);
      closeSessionIndexConnections();

      const target = sameFile ? f : { ...f, output: join(f.root, "rebuilt.db") };
      expect(build(target, ["--force", "--carry-from", f.output])).toMatchObject({
        kept: 2,
        index_excluded: 1,
        index_excluded_carried: 1,
      });
      expect(rows(target.output, "SELECT run_id FROM runs ORDER BY run_id")).toEqual([
        { run_id: "desk-full" },
        { run_id: "nocwd" },
      ]);
      expect(
        rows(target.output, "SELECT run_id, verdict FROM skipped_runs ORDER BY run_id"),
      ).toEqual([
        { run_id: "desk-prefix", verdict: "strict_prefix" },
        { run_id: "index-exclude:src-gone", verdict: "index_excluded" },
        { run_id: "plain", verdict: "index_excluded" },
      ]);
      expect(
        rows(target.output, "SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH 'ordinary'"),
      ).toEqual([{ n: 0 }]);
      for (const source of ["src-plain", "src-gone"])
        expect(laterSegment(target, source, `${source}-tail`)).toMatchObject({
          status: "index_excluded",
          index_exclude: { via: "sticky" },
        });
    });
  }
});

describe("validate-session-index", () => {
  test("coverage is matched by run ID: a marker cannot hide a missing manifest run", () => {
    const f = fixture();
    build(f, ["--exclude", SECURE, "--no-carry"]);
    const ids = {
      kept: ["desk-full", "plain", "nocwd"].map((run_id) => ({
        run_id,
        started_at: 1,
        captured_at: 2,
      })),
      skipped: ["desk-prefix"],
    };
    const db = new Database(f.output, { strict: true });
    try {
      expect(manifestCoverageFailures(db, ids).failures).toEqual([]);
      expect([...manifestCoverageFailures(db, ids).excluded].sort()).toEqual([
        "desk-full",
        "desk-prefix",
      ]);
      // Drop a kept run and add a marker and a deferred row: the counts would still add up.
      db.exec("PRAGMA foreign_keys = ON");
      db.exec(
        "DELETE FROM chunk_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE run_id = 'plain')",
      );
      db.exec("DELETE FROM runs WHERE run_id = 'plain'");
      db.exec(`INSERT INTO skipped_runs VALUES
        ('index-exclude:src-x', 'index-exclude:src-x', 'src-x', 'src-x', 'index_excluded', 0, 1, '', 0, ''),
        ('later-tail', 'later-tail', 'src-y', 'src-y', 'index_unknown', 1, 2, 'p', 1, 'x')`);
      expect(sessionIndexCounts(db)).toMatchObject({ runs: 1, skipped: 4, exclusion_skips: 4 });
      expect(manifestCoverageFailures(db, ids).failures).toEqual([
        "kept manifest Runs missing: 1 (plain)",
      ]);
      // A lineage skip the manifest does not list, and an orphan covering reference.
      db.exec(
        "INSERT INTO skipped_runs VALUES ('orphan', 'gone-run', 's', 'g', 'strict_prefix', 1, 2, 'p', 1, 'x')",
      );
      expect(manifestCoverageFailures(db, ids).failures).toContain(
        "lineage skips not in the manifest: 1 (orphan)",
      );
      expect(sessionIndexCounts(db).missing_covering_runs).toBe(1);
    } finally {
      db.close(false);
    }
  });

  function validate(f: ReturnType<typeof fixture>) {
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        VALIDATOR,
        "--db",
        f.output,
        "--manifest",
        f.manifest,
        "--run-store",
        f.runStore,
        "--samples",
        "5",
        "--query",
        "ordinary",
      ],
      // Typesense parity is skipped when its health check fails; point it at a closed port.
      env: { PATH: process.env.PATH ?? "", HOME: f.root, TYPESENSE_URL: "http://127.0.0.1:9" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = result.stdout.toString();
    const report = JSON.parse(out.slice(out.indexOf("{"))) as { failures: string[] };
    return {
      exitCode: result.exitCode,
      failures: report.failures,
      stderr: result.stderr.toString(),
    };
  }

  test("the command accepts a valid exclusion-enabled database and rejects a broken one", () => {
    const f = fixture();
    build(f, ["--exclude", SECURE, "--no-carry"]);
    const ok = validate(f);
    expect(ok.failures).toEqual([]);
    expect(ok.exitCode).toBe(0);

    const db = new Database(f.output, { strict: true });
    db.exec(
      "INSERT INTO skipped_runs VALUES ('index-exclude:src-x', 'index-exclude:src-x', 'src-x', 'src-x', 'index_excluded', 0, 1, '', 0, '')",
    );
    db.exec("DELETE FROM skipped_runs WHERE run_id = 'desk-prefix'");
    db.close(false);
    const broken = validate(f);
    expect(broken.exitCode).toBe(1);
    expect(broken.failures).toEqual(["skipped manifest Runs missing: 1 (desk-prefix)"]);
  });
});
