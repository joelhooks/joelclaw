import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonl } from "../src/chunking";
import { harnessCwds, matchIndexExclude, parseIndexExclude } from "../src/index-exclude";
import {
  appendSessionCapture,
  recordIndexExclusionsAt,
  reevaluateDeferredIndex,
  type SessionCaptureAppendInput,
} from "../src/session-index";
import { recordIndexExclusions } from "../src/index-exclusion";

const SECURE = "/home/test/Code/protected-desk";
const OTHER = "/home/test/Code/ordinary";

describe("parseIndexExclude", () => {
  test("empty or unset means nothing is excluded", () => {
    expect(parseIndexExclude(undefined)).toEqual({ prefixes: [], ignored: [] });
    expect(parseIndexExclude(" ,\n ")).toEqual({ prefixes: [], ignored: [] });
  });

  test("splits on commas and newlines, expands ~, normalizes, dedupes, ignores relative entries", () => {
    expect(
      parseIndexExclude(" /a/b/ ,~/sec\n/a/b, relative/dir ,/x/./y/../z", "/home/test"),
    ).toEqual({ prefixes: ["/a/b", "/home/test/sec", "/x/z"], ignored: ["relative/dir"] });
  });
});

describe("matchIndexExclude", () => {
  test("matches on a path boundary only", () => {
    expect(matchIndexExclude(SECURE, [SECURE])).toBe(SECURE);
    expect(matchIndexExclude(`${SECURE}/sub/dir/`, [SECURE])).toBe(SECURE);
    expect(matchIndexExclude(`${SECURE}-old`, [SECURE])).toBeUndefined();
    expect(matchIndexExclude("relative", [SECURE])).toBeUndefined();
  });
});

describe("harnessCwds", () => {
  test("reads Pi headers, Claude entries and Codex payloads, never message text", () => {
    const entries = parseJsonl(
      [
        JSON.stringify({ type: "session", version: 3, cwd: "/pi" }),
        JSON.stringify({ type: "user", cwd: "/claude", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "session_meta", payload: { cwd: "/codex" } }),
        JSON.stringify({ type: "turn_context", payload: { cwd: "/codex" } }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: `{"type":"session","cwd":"${SECURE}"}` },
        }),
      ].join("\n"),
    );
    expect(harnessCwds(entries)).toEqual(["/pi", "/claude", "/codex"]);
  });
});

let testDirectory = "";
let databasePath = "";
let sourceCounter = 0;

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), "index-exclude-test-"));
  databasePath = join(testDirectory, "sessions.db");
  const db = new Database(databasePath, { create: true, strict: true });
  // Same tables as the live index, minus skipped_runs: the writer must create it on first need.
  db.exec(`
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, machine_id TEXT NOT NULL,
      agent_runtime TEXT NOT NULL, conversation_id TEXT, parent_run_id TEXT,
      source_identity TEXT NOT NULL, prefix_group_identity TEXT NOT NULL,
      verdict TEXT NOT NULL, started_at INTEGER NOT NULL, captured_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL, jsonl_path TEXT NOT NULL, jsonl_bytes INTEGER NOT NULL,
      jsonl_sha256 TEXT NOT NULL, turn_count INTEGER NOT NULL, chunk_count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE chunks (
      rowid INTEGER PRIMARY KEY, chunk_id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
      chunk_idx INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
      started_at INTEGER NOT NULL, token_count INTEGER NOT NULL,
      UNIQUE(run_id, chunk_idx)
    ) STRICT;
    CREATE VIRTUAL TABLE chunk_fts USING fts5(
      text, content='chunks', content_rowid='rowid', tokenize='unicode61'
    );
  `);
  db.close(false);
});

afterEach(() => {
  rmSync(testDirectory, { recursive: true, force: true });
  delete process.env.SESSION_INDEX_EXCLUDE;
});

function message(content: string, index = 0): string {
  return JSON.stringify({
    type: "message",
    timestamp: new Date(1_721_238_660_000 + index * 1000).toISOString(),
    message: { role: "user", content },
  });
}

function piHead(cwd: string): string {
  return `${JSON.stringify({ type: "session", version: 3, cwd })}\n${message("hello from the head")}\n`;
}

function newSource(): string {
  sourceCounter += 1;
  return `sha256:${createHash("sha256").update(`source-${sourceCounter}`).digest("hex")}`;
}

function capture(
  runId: string,
  jsonl: string,
  source: string,
  fromOffset: number,
  indexExclude?: readonly string[],
): SessionCaptureAppendInput {
  const capturePath = join(testDirectory, `${runId}.jsonl`);
  writeFileSync(capturePath, jsonl);
  const bytes = Buffer.byteLength(jsonl);
  return {
    databasePath,
    capturePath,
    runId,
    userId: "user",
    machineId: "test-machine",
    agentRuntime: "pi",
    sourceIdentity: source,
    fromOffset,
    toOffset: fromOffset + bytes,
    startedAt: 1_721_238_660_000,
    capturedAt: 1_721_238_700_000,
    jsonlPath: capturePath,
    jsonlBytes: bytes,
    jsonlSha256: createHash("sha256").update(jsonl).digest("hex"),
    ...(indexExclude ? { indexExclude } : {}),
  };
}

function rows(sql: string, ...params: string[]): unknown[] {
  const db = new Database(databasePath, { readonly: true, strict: true });
  try {
    return db.query(sql).all(...params);
  } finally {
    db.close(false);
  }
}

function claudeEntry(cwd: string, content: string, index = 0): string {
  return JSON.stringify({
    type: "user",
    cwd,
    timestamp: new Date(1_721_238_660_000 + index * 1000).toISOString(),
    message: { role: "user", content },
  });
}

describe("appendSessionCapture index exclusion", () => {
  test("default (no setting, no sticky rows) indexes as before and reports no exclusion", () => {
    const result = appendSessionCapture(capture("plain", piHead(SECURE), newSource(), 0));
    expect(result.status).toBe("appended");
    expect(result.index_exclude).toBeUndefined();
    expect(result.chunk_count).toBe(1);
    expect(rows("SELECT name FROM sqlite_master WHERE name = 'skipped_runs'")).toEqual([]);
  });

  test("excludes a head whose own cwd matches, records the skip, and replays idempotently", () => {
    const source = newSource();
    const input = capture("secure-0", piHead(`${SECURE}/lane`), source, 0, [SECURE]);
    const result = appendSessionCapture(input);
    expect(result).toMatchObject({
      status: "index_excluded",
      chunk_count: 0,
      text_bytes: 0,
      index_exclude: { decision: "excluded", via: "cwd", prefix: SECURE },
    });
    expect(result.analysis.turn_count).toBe(1);
    expect(rows("SELECT run_id FROM runs")).toEqual([]);
    expect(rows("SELECT count(*) AS n FROM chunks")).toEqual([{ n: 0 }]);
    expect(
      rows(
        "SELECT run_id, covering_run_id, source_identity, verdict, jsonl_path FROM skipped_runs",
      ),
    ).toEqual([
      {
        run_id: "secure-0",
        covering_run_id: "secure-0",
        source_identity: source,
        verdict: "index_excluded",
        jsonl_path: input.jsonlPath,
      },
    ]);
    expect(appendSessionCapture(input).status).toBe("index_excluded");
    expect(rows("SELECT count(*) AS n FROM skipped_runs")).toEqual([{ n: 1 }]);
  });

  test("a later segment with no header stays excluded through the sticky source row", () => {
    const source = newSource();
    const head = piHead(SECURE);
    appendSessionCapture(capture("s-0", head, source, 0, [SECURE]));
    const tail = `${message("later secret-desk talk", 2)}\n`;
    const result = appendSessionCapture(
      capture("s-1", tail, source, Buffer.byteLength(head), [SECURE]),
    );
    expect(result).toMatchObject({
      status: "index_excluded",
      index_exclude: { decision: "excluded", via: "sticky" },
    });
    expect(rows("SELECT count(*) AS n FROM chunks")).toEqual([{ n: 0 }]);
  });

  test("a session indexed before the setting existed stops indexing at its next segment", () => {
    const source = newSource();
    const head = piHead(SECURE);
    expect(appendSessionCapture(capture("pre-0", head, source, 0)).status).toBe("appended");
    const tail = `${message("after the setting", 2)}\n`;
    const result = appendSessionCapture(
      capture("pre-1", tail, source, Buffer.byteLength(head), [SECURE]),
    );
    expect(result).toMatchObject({
      status: "index_excluded",
      index_exclude: { decision: "excluded", via: "head", prefix: SECURE },
    });
    expect(rows("SELECT run_id FROM runs")).toEqual([{ run_id: "pre-0" }]);
  });

  test("a protected session stays excluded after a cd: its head decides, not the segment's own cwd", () => {
    const source = newSource();
    const head = `${claudeEntry(SECURE, "start in the desk")}\n`;
    expect(appendSessionCapture(capture("cd-0", head, source, 0)).status).toBe("appended");
    const moved = `${claudeEntry(OTHER, "cd somewhere ordinary", 1)}\n`;
    const result = appendSessionCapture(
      capture("cd-1", moved, source, Buffer.byteLength(head), [SECURE]),
    );
    expect(result).toMatchObject({
      status: "index_excluded",
      index_exclude: { decision: "excluded", via: "head", prefix: SECURE },
    });
  });

  test("a later segment of an ordinary session is kept by its head", () => {
    const source = newSource();
    const head = piHead(OTHER);
    expect(appendSessionCapture(capture("o-0", head, source, 0, [SECURE])).index_exclude).toEqual({
      decision: "kept",
      via: "cwd",
    });
    const result = appendSessionCapture(
      capture("o-1", `${message("more", 2)}\n`, source, Buffer.byteLength(head), [SECURE]),
    );
    expect(result).toMatchObject({
      status: "appended",
      chunk_count: 1,
      index_exclude: { decision: "kept", via: "head" },
    });
  });

  test("a later segment that cd'd into a protected dir is excluded by its own cwd", () => {
    const source = newSource();
    const head = `${claudeEntry(OTHER, "start")}\n`;
    appendSessionCapture(capture("in-0", head, source, 0, [SECURE]));
    const moved = `${claudeEntry(`${SECURE}/x`, "cd into the desk", 1)}\n`;
    expect(
      appendSessionCapture(capture("in-1", moved, source, Buffer.byteLength(head), [SECURE]))
        .index_exclude,
    ).toMatchObject({ decision: "excluded", via: "cwd" });
  });

  test("headless before head fails closed, then is indexed when an ordinary head arrives", () => {
    const source = newSource();
    const head = piHead(OTHER);
    const tail = `${message("tail first", 2)}\n`;
    const early = appendSessionCapture(
      capture("hb-1", tail, source, Buffer.byteLength(head), [SECURE]),
    );
    expect(early).toMatchObject({
      status: "index_unknown",
      index_exclude: { decision: "unknown" },
    });
    expect(rows("SELECT run_id, verdict FROM skipped_runs")).toEqual([
      { run_id: "hb-1", verdict: "index_unknown" },
    ]);
    expect(rows("SELECT count(*) AS n FROM chunks")).toEqual([{ n: 0 }]);

    const late = appendSessionCapture(capture("hb-0", head, source, 0, [SECURE]));
    expect(late).toMatchObject({
      status: "appended",
      deferred_resolved: { indexed: 1, excluded: 0, stuck: 0 },
    });
    expect(rows("SELECT run_id FROM runs ORDER BY run_id")).toEqual([
      { run_id: "hb-0" },
      { run_id: "hb-1" },
    ]);
    expect(rows("SELECT count(*) AS n FROM skipped_runs")).toEqual([{ n: 0 }]);
    expect(rows("SELECT count(*) AS n FROM index_deferred")).toEqual([{ n: 0 }]);
  });

  test("headless before a protected head becomes excluded when the head arrives", () => {
    const source = newSource();
    const head = piHead(SECURE);
    const tail = `${message("desk tail first", 2)}\n`;
    appendSessionCapture(capture("hs-1", tail, source, Buffer.byteLength(head), [SECURE]));
    const late = appendSessionCapture(capture("hs-0", head, source, 0, [SECURE]));
    expect(late).toMatchObject({
      status: "index_excluded",
      deferred_resolved: { indexed: 0, excluded: 1, stuck: 0 },
    });
    expect(rows("SELECT run_id, verdict FROM skipped_runs ORDER BY run_id")).toEqual([
      { run_id: "hs-0", verdict: "index_excluded" },
      { run_id: "hs-1", verdict: "index_excluded" },
    ]);
    expect(rows("SELECT count(*) AS n FROM chunks")).toEqual([{ n: 0 }]);
  });

  test("an unreadable head fails closed; re-evaluation settles it once the head is readable", () => {
    const source = newSource();
    const head = piHead(OTHER);
    const headInput = capture("uh-0", head, source, 0);
    appendSessionCapture(headInput);
    renameSync(headInput.jsonlPath, `${headInput.jsonlPath}.moved`);
    const tail = `${message("tail", 2)}\n`;
    expect(
      appendSessionCapture(capture("uh-1", tail, source, Buffer.byteLength(head), [SECURE])).status,
    ).toBe("index_unknown");
    expect(reevaluateDeferredIndex(databasePath, [SECURE])).toEqual({
      sources: 1,
      indexed: 0,
      excluded: 0,
      still_deferred: 1,
    });
    renameSync(`${headInput.jsonlPath}.moved`, headInput.jsonlPath);
    expect(reevaluateDeferredIndex(databasePath, [SECURE])).toEqual({
      sources: 1,
      indexed: 1,
      excluded: 0,
      still_deferred: 0,
    });
    expect(rows("SELECT run_id FROM runs ORDER BY run_id")).toEqual([
      { run_id: "uh-0" },
      { run_id: "uh-1" },
    ]);
  });

  test("exclusion is sticky: a changed or empty setting does not re-admit an excluded source", () => {
    const source = newSource();
    const head = piHead(SECURE);
    appendSessionCapture(capture("st-0", head, source, 0, [SECURE]));
    let offset = Buffer.byteLength(head);
    for (const [runId, prefixes] of [
      ["st-1", [OTHER]],
      ["st-2", []],
    ] as const) {
      const tail = `${message(`after the change ${runId}`, 3)}\n`;
      expect(
        appendSessionCapture(capture(runId, tail, source, offset, prefixes)).index_exclude,
      ).toEqual({
        decision: "excluded",
        via: "sticky",
      });
      offset += Buffer.byteLength(tail);
    }
    expect(rows("SELECT count(*) AS n FROM runs")).toEqual([{ n: 0 }]);
  });

  test("indexExclude: false turns exclusion off, sticky rows included", () => {
    const source = newSource();
    const head = piHead(SECURE);
    appendSessionCapture(capture("off-0", head, source, 0, [SECURE]));
    const result = appendSessionCapture({
      ...capture("off-1", `${message("cell writer", 2)}\n`, source, Buffer.byteLength(head)),
      indexExclude: false,
    });
    expect(result.status).toBe("appended");
    expect(result.index_exclude).toBeUndefined();
  });

  test("reads the setting from SESSION_INDEX_EXCLUDE when no option is passed", () => {
    process.env.SESSION_INDEX_EXCLUDE = `${OTHER}, ${SECURE}`;
    const result = appendSessionCapture(capture("env-0", piHead(SECURE), newSource(), 0));
    expect(result.status).toBe("index_excluded");
  });
});

describe("exclusion under concurrent writers and re-evaluation", () => {
  test("an exclusion recorded between analysis and the write lock is honoured", () => {
    const source = newSource();
    const head = piHead(OTHER);
    appendSessionCapture(capture("race-0", head, source, 0, [SECURE]));
    const result = appendSessionCapture({
      ...capture(
        "race-1",
        `${message("written after the record", 2)}\n`,
        source,
        Buffer.byteLength(head),
        [SECURE],
      ),
      // Another process records the source as excluded after this append analysed its capture
      // (and, before the fix, after it had already decided "kept").
      beforeWriteLock: () => {
        const other = new Database(databasePath, { strict: true });
        try {
          other.exec("BEGIN IMMEDIATE");
          recordIndexExclusions(other, { sources: [source] });
          other.exec("COMMIT");
        } finally {
          other.close(false);
        }
      },
    });
    expect(result).toMatchObject({
      status: "index_excluded",
      chunk_count: 0,
      index_exclude: { decision: "excluded", via: "sticky" },
    });
    expect(rows("SELECT count(*) AS n FROM chunks WHERE run_id = 'race-1'")).toEqual([{ n: 0 }]);
    expect(rows("SELECT run_id, verdict FROM skipped_runs ORDER BY run_id")).toEqual([
      { run_id: "race-0", verdict: "index_excluded" },
      { run_id: "race-1", verdict: "index_excluded" },
    ]);
    expect(result.phase_ms.write_lock_ms).toBeGreaterThan(0);
  });

  function deferProtectedTail(prefix: string) {
    const source = newSource();
    const head = piHead(prefix);
    const headInput = capture(`rv-${source.slice(-6)}-0`, head, source, 0);
    appendSessionCapture(headInput);
    renameSync(headInput.jsonlPath, `${headInput.jsonlPath}.moved`);
    const tail = `${message("deferred tail", 2)}\n`;
    const tailRun = `rv-${source.slice(-6)}-1`;
    expect(
      appendSessionCapture(capture(tailRun, tail, source, Buffer.byteLength(head), [SECURE]))
        .status,
    ).toBe("index_unknown");
    renameSync(`${headInput.jsonlPath}.moved`, headInput.jsonlPath);
    return tailRun;
  }

  test("index-reevaluate refuses with no prefixes and leaves the deferred capture alone", () => {
    const tailRun = deferProtectedTail(SECURE);
    expect(() => reevaluateDeferredIndex(databasePath, [])).toThrow(/refusing.*--keep-all/);
    expect(rows("SELECT run_id, verdict FROM skipped_runs")).toEqual([
      { run_id: tailRun, verdict: "index_unknown" },
    ]);
    expect(reevaluateDeferredIndex(databasePath, [SECURE])).toEqual({
      sources: 1,
      indexed: 0,
      excluded: 1,
      still_deferred: 0,
    });
    expect(rows("SELECT run_id, verdict FROM skipped_runs")).toEqual([
      { run_id: tailRun, verdict: "index_excluded" },
    ]);
  });

  test("index-reevaluate --keep-all indexes deferred captures only when asked outright", () => {
    const tailRun = deferProtectedTail(OTHER);
    expect(reevaluateDeferredIndex(databasePath, [], { keepAll: true })).toEqual({
      sources: 1,
      indexed: 1,
      excluded: 0,
      still_deferred: 0,
    });
    expect(rows("SELECT count(*) AS n FROM runs WHERE run_id = ?", tailRun)).toEqual([{ n: 1 }]);
  });
});

describe("recordIndexExclusionsAt (before a purge)", () => {
  test("records every run of a protected source; after a purge its next segment stays excluded", () => {
    const secure = newSource();
    const ordinary = newSource();
    const head = piHead(SECURE);
    const tail = `${message("indexed before the setting", 2)}\n`;
    appendSessionCapture(capture("p-0", head, secure, 0));
    appendSessionCapture(capture("p-1", tail, secure, Buffer.byteLength(head)));
    appendSessionCapture(capture("q-0", piHead(OTHER), ordinary, 0));

    const dry = recordIndexExclusionsAt(databasePath, { prefixes: [SECURE] }, true);
    expect(dry).toEqual({ sources: [secure], run_ids: ["p-0", "p-1"], unreadable_heads: 0 });
    expect(rows("SELECT name FROM sqlite_master WHERE name = 'skipped_runs'")).toEqual([]);

    expect(recordIndexExclusionsAt(databasePath, { prefixes: [SECURE] })).toEqual(dry);
    expect(rows("SELECT run_id, verdict FROM skipped_runs ORDER BY run_id")).toEqual([
      { run_id: "p-0", verdict: "index_excluded" },
      { run_id: "p-1", verdict: "index_excluded" },
    ]);

    // The desk's purge, simulated: the source's runs and chunks go.
    const db = new Database(databasePath, { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    db.query(
      "DELETE FROM chunk_fts WHERE rowid IN (SELECT rowid FROM chunks WHERE run_id LIKE 'p-%')",
    ).run();
    db.query("DELETE FROM runs WHERE source_identity = ?").run(secure);
    db.close(false);

    const later = `${message("after the purge", 3)}\n`;
    const result = appendSessionCapture(
      capture("p-2", later, secure, Buffer.byteLength(head) + Buffer.byteLength(tail), []),
    );
    expect(result).toMatchObject({
      status: "index_excluded",
      index_exclude: { decision: "excluded", via: "sticky" },
    });
  });

  test("an explicit source with no runs left gets one marker row", () => {
    const source = newSource();
    expect(recordIndexExclusionsAt(databasePath, { sources: [source] })).toEqual({
      sources: [source],
      run_ids: [`index-exclude:${source}`],
      unreadable_heads: 0,
    });
    const result = appendSessionCapture(capture("m-5", `${message("x", 5)}\n`, source, 900));
    expect(result.status).toBe("index_excluded");
  });
});
