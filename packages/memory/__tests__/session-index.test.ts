import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkTurns } from "../src/chunking";
import { appendSessionCapture, type SessionCaptureAppendInput } from "../src/session-index";

let testDirectory = "";
let databasePath = "";

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), "session-index-test-"));
  databasePath = join(testDirectory, "sessions.db");
  const db = new Database(databasePath, { create: true, strict: true });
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
});

function conversationJsonl(contents: string[]): string {
  const lines = ['{"type":"session","version":3}'];
  contents.forEach((content, index) => {
    lines.push(
      JSON.stringify({
        type: "message",
        timestamp: new Date(1_721_238_660_000 + index * 1000).toISOString(),
        message: { role: index % 2 === 0 ? "user" : "assistant", content },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

function captureInput(runId: string, jsonl: string): SessionCaptureAppendInput {
  const capturePath = join(testDirectory, `${runId}.jsonl`);
  writeFileSync(capturePath, jsonl);
  return {
    databasePath,
    capturePath,
    runId,
    userId: "joel",
    machineId: "test-machine",
    agentRuntime: "pi",
    sourceIdentity: `sha256:${"b".repeat(64)}`,
    fromOffset: 0,
    toOffset: Buffer.byteLength(jsonl),
    startedAt: 1_721_238_660_000,
    capturedAt: 1_721_238_700_000,
    jsonlPath: capturePath,
    jsonlBytes: Buffer.byteLength(jsonl),
    jsonlSha256: createHash("sha256").update(jsonl).digest("hex"),
  };
}

function storedTextBytes(runId: string): number {
  const db = new Database(databasePath, { readonly: true, strict: true });
  try {
    const rows = db.query("SELECT text FROM chunks WHERE run_id = ?").all(runId) as Array<{
      text: string;
    }>;
    return rows.reduce((sum, row) => sum + Buffer.byteLength(row.text, "utf8"), 0);
  } finally {
    db.close(false);
  }
}

describe("appendSessionCapture text_bytes", () => {
  test("reports the UTF-8 bytes of the inserted chunk text", () => {
    const result = appendSessionCapture(
      captureInput("run-ascii", conversationJsonl(["hello there", "general kenobi", "ok"])),
    );

    expect(result.status).toBe("appended");
    expect(result.chunk_count).toBe(3);
    expect(result.turn_count).toBe(3);
    expect(result.text_bytes).toBeGreaterThan(0);
    expect(result.text_bytes).toBe(storedTextBytes("run-ascii"));
  });

  test("counts bytes, not UTF-16 code units, for multi-byte text", () => {
    const result = appendSessionCapture(
      captureInput(
        "run-utf8",
        conversationJsonl(["héllo 🐀 rat", "日本語のテキスト", "naïve café ✓"]),
      ),
    );

    const db = new Database(databasePath, { readonly: true, strict: true });
    const texts = (
      db.query("SELECT text FROM chunks WHERE run_id = ?").all("run-utf8") as Array<{
        text: string;
      }>
    ).map((row) => row.text);
    db.close(false);
    const codeUnits = texts.reduce((sum, text) => sum + text.length, 0);

    expect(result.status).toBe("appended");
    expect(result.text_bytes).toBe(storedTextBytes("run-utf8"));
    expect(result.text_bytes).toBeGreaterThan(codeUnits);
  });

  test("reports zero for an already-indexed replay", () => {
    const input = captureInput("run-replay", conversationJsonl(["first", "second"]));
    const first = appendSessionCapture(input);
    const replay = appendSessionCapture(input);

    expect(first.text_bytes).toBe(storedTextBytes("run-replay"));
    expect(replay).toMatchObject({
      status: "already_indexed",
      chunk_count: 2,
      turn_count: 0,
      text_bytes: 0,
    });
  });

  test("reports zero for a fresh Run ID at an indexed source cursor", () => {
    const jsonl = conversationJsonl(["first", "second"]);
    appendSessionCapture(captureInput("run-cursor-a", jsonl));
    const replay = appendSessionCapture(captureInput("run-cursor-b", jsonl));

    expect(replay).toMatchObject({
      status: "already_indexed",
      run_id: "run-cursor-a",
      turn_count: 0,
      text_bytes: 0,
    });
  });
});

describe("appendSessionCapture chunk layout", () => {
  test("a key at the 32,000-char cap followed by another turn appends with unique chunk indices", () => {
    // The old trigger: redaction after the clip lengthened a capped turn past 8,000 tokens, it split
    // into indices 0 and 1, and the next turn also got 1, breaking UNIQUE(run_id, chunk_idx).
    // Redaction now precedes the clip, so the turn stays one chunk; indices are sequential anyway.
    const key = ["AKIA", "EXAMPLEEXAMPLEXX"].join("");
    const capped = `${"x".repeat(31_970)} ${key} ${"y".repeat(20)}`;
    const result = appendSessionCapture(
      captureInput("run-split", conversationJsonl([capped, "after"])),
    );
    expect(result).toMatchObject({ status: "appended", turn_count: 2, chunk_count: 2 });
    const db = new Database(databasePath, { readonly: true, strict: true });
    const stored = db
      .query(
        "SELECT chunk_idx, substr(text, 1, 5) AS head, length(text) AS len FROM chunks WHERE run_id = ? ORDER BY chunk_idx",
      )
      .all("run-split");
    db.close(false);
    expect(stored).toEqual([
      { chunk_idx: 0, head: "xxxxx", len: 32_000 },
      { chunk_idx: 1, head: "after", len: 5 },
    ]);
  });

  test("a split turn and the turn after it store under UNIQUE(run_id, chunk_idx)", () => {
    const chunks = chunkTurns([
      { role: "assistant", text: "x".repeat(40_000), started_at: 1, token_estimate: 10_000 },
      { role: "user", text: "after", started_at: 2, token_estimate: 2 },
    ]);
    expect(chunks.map((chunk) => chunk.chunk_idx)).toEqual([0, 1, 2]);
    const db = new Database(":memory:", { strict: true });
    db.exec(
      "CREATE TABLE chunks (run_id TEXT NOT NULL, chunk_idx INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE(run_id, chunk_idx)) STRICT",
    );
    const insert = db.query("INSERT INTO chunks (run_id, chunk_idx, text) VALUES ('r', ?, ?)");
    for (const chunk of chunks) insert.run(chunk.chunk_idx, chunk.text);
    expect(db.query("SELECT count(*) AS n FROM chunks").get()).toEqual({ n: 3 });
    db.close(false);
  });

  test("a credential across the 32,000-char clip leaves no fragment in chunks or FTS", () => {
    const key = ["AKIA", "EXAMPLEEXAMPLEXX"].join("");
    // The key starts 8 chars before the clip: clipping first would keep "AKIAEXAM", which no
    // pattern matches. Redacting first leaves only (part of) the tag.
    const text = `${"w ".repeat(15_996)}${key} tail`;
    expect(text.indexOf(key)).toBe(31_992);
    appendSessionCapture(captureInput("run-clip", conversationJsonl([text])));
    const db = new Database(databasePath, { readonly: true, strict: true });
    const chunks = db.query("SELECT text FROM chunks WHERE run_id = ?").all("run-clip") as Array<{
      text: string;
    }>;
    const fragment = key.slice(0, 8);
    const fts = db
      .query("SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH ?")
      .get(`"${fragment}"*`) as { n: number };
    db.close(false);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text.length).toBe(32_000);
    expect(chunks[0]!.text).not.toContain(fragment);
    expect(chunks[0]!.text.endsWith("[REDACTE")).toBe(true);
    expect(fts.n).toBe(0);
  });
});
