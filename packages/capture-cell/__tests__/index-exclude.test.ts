import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { closeSessionIndexConnections } from "@joelclaw/memory";
import { appendCapture } from "../src/append";
import { serveWarnings } from "../src/cli";
import { type IndexSide, judge } from "../src/compare";
import { main as intakeMain } from "../src/intake/cli";
import type { ShadowVerdict, Verdict } from "../src/types";
import {
  createSessionsDb,
  indexWithWriter,
  OBSERVED_APPENDED,
  SOURCE,
  tempRoot,
  writeCapture,
} from "./fixtures";

const NOW = 1_800_000_000_000;
const SECURE = "/home/test/Code/protected-desk";

function verdict(kind: Verdict): ShadowVerdict {
  return {
    ...OBSERVED_APPENDED,
    observed: kind,
    run_id: "run-x",
    verdict: kind,
    decided_at: NOW - 60 * 60_000,
  };
}

const row = {
  run_id: "run-x",
  chunk_count: 2,
  turn_count: 3,
  source_identity: SOURCE,
  jsonl_sha256: "s",
};
const sides: Record<IndexSide["kind"], IndexSide> = {
  run: { kind: "run", ...row },
  cursor: { kind: "cursor", ...row, run_id: "run-other" },
  absent: { kind: "absent" },
};

describe("compare judge with index exclusion verdicts", () => {
  test("index_excluded matches unless the index appended this very run", () => {
    expect(judge(verdict("index_excluded"), sides.absent, NOW)).toEqual({ result: "match" });
    expect(judge(verdict("index_excluded"), sides.cursor, NOW)).toEqual({ result: "match" });
    expect(judge(verdict("index_excluded"), sides.run, NOW)).toEqual({
      result: "mismatch",
      kind: "verdict",
      reason: "cell index_excluded; index appended this run",
    });
  });

  test("index_unknown matches every index state: it is indexed or excluded once its head is known", () => {
    for (const side of Object.values(sides))
      expect(judge(verdict("index_unknown"), side, NOW)).toEqual({ result: "match" });
  });

  test("conflict still mismatches an appended run", () => {
    expect(judge(verdict("conflict"), sides.run, NOW)).toMatchObject({ result: "mismatch" });
  });
});

describe("capture-cell serve warnings", () => {
  test("warns that serve ignores SESSION_INDEX_EXCLUDE when it is set", () => {
    expect(serveWarnings({ SESSION_INDEX_EXCLUDE: SECURE })).toEqual([
      "[capture-cell] SESSION_INDEX_EXCLUDE is ignored by capture-cell serve; capture-intake append enforces it",
    ]);
  });

  test("is silent when the setting is unset or blank", () => {
    expect(serveWarnings({})).toEqual([]);
    expect(serveWarnings({ SESSION_INDEX_EXCLUDE: "  \n" })).toEqual([]);
  });
});

function deskLines(cwd: string, text: string, minute = 0): string {
  const line = JSON.stringify({
    type: "user",
    cwd,
    timestamp: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`,
    message: { role: "user", content: text },
  });
  return `${line}\n`;
}

function query(path: string, sql: string): unknown {
  const db = new Database(path, { readonly: true, strict: true });
  try {
    return db.query(sql).all();
  } finally {
    db.close(false);
  }
}

let cleanups: Array<() => void> = [];
afterEach(() => {
  closeSessionIndexConnections();
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

function setup() {
  const f = tempRoot();
  cleanups.push(f.cleanup);
  const sessions = join(f.root, "sessions.db");
  createSessionsDb(sessions);
  return { root: f.root, sessions };
}

describe("cell writer and exclusion", () => {
  test("indexExclude false (the cell writer) appends even a sticky-excluded source", () => {
    const { root, sessions } = setup();
    const head = deskLines(SECURE, "desk head");
    const first = appendCapture(writeCapture(root, "c-0", head, { source_identity: SOURCE }), {
      sessionsDbPath: sessions,
      readTimeoutMs: 100,
      indexExclude: [SECURE],
    });
    expect(first.observed).toBe("index_excluded");
    const tail = writeCapture(root, "c-1", deskLines(SECURE, "desk tail", 1), {
      source_identity: SOURCE,
      from_offset: Buffer.byteLength(head),
    });
    const sticky = appendCapture(tail, {
      sessionsDbPath: sessions,
      readTimeoutMs: 100,
      indexExclude: [],
    });
    expect(sticky).toMatchObject({ observed: "index_excluded", index_exclude: { via: "sticky" } });
    const tail2 = writeCapture(root, "c-2", deskLines(SECURE, "cell writer", 2), {
      source_identity: SOURCE,
      from_offset: Buffer.byteLength(head) + tail.jsonl_bytes,
    });
    const off = appendCapture(tail2, {
      sessionsDbPath: sessions,
      readTimeoutMs: 100,
      indexExclude: false,
    });
    expect(off.observed).toBe("appended");
    expect(off.index_exclude).toBeUndefined();
  });
});

describe("capture-intake index commands", () => {
  test("index-exclude-record reports on --dry-run, then records; index-reevaluate reports", async () => {
    const { root, sessions } = setup();
    indexWithWriter(
      sessions,
      writeCapture(root, "r-0", deskLines(SECURE, "desk head"), { source_identity: SOURCE }),
    );
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    const lastLine = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    try {
      expect(
        await intakeMain(
          ["index-exclude-record", "--db", sessions, "--prefix", SECURE, "--dry-run"],
          {},
        ),
      ).toBe(0);
      expect(lastLine()).toEqual({
        dry_run: true,
        sources: [SOURCE],
        run_ids: ["r-0"],
        unreadable_heads: 0,
      });
      expect(query(sessions, "SELECT name FROM sqlite_master WHERE name = 'skipped_runs'")).toEqual(
        [],
      );
      expect(
        await intakeMain(["index-exclude-record", "--db", sessions, "--source", SOURCE], {}),
      ).toBe(0);
      expect(query(sessions, "SELECT run_id, verdict FROM skipped_runs")).toEqual([
        { run_id: "r-0", verdict: "index_excluded" },
      ]);
      expect(
        await intakeMain(["index-reevaluate", "--db", sessions], { SESSION_INDEX_EXCLUDE: SECURE }),
      ).toBe(0);
      expect(lastLine()).toEqual({ sources: 0, indexed: 0, excluded: 0, still_deferred: 0 });
    } finally {
      log.mockRestore();
    }
  });

  test("index-exclude-record refuses without a target or with a relative prefix", async () => {
    const { sessions } = setup();
    await expect(intakeMain(["index-exclude-record", "--db", sessions], {})).rejects.toThrow(
      "usage",
    );
    await expect(
      intakeMain(["index-exclude-record", "--db", sessions, "--prefix", "relative/dir"], {}),
    ).rejects.toThrow("usage");
  });
});
