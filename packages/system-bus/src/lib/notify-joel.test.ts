import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifyJoel, redactJoelMessage } from "./notify-joel";

const input = { kind: "needs_joel" as const, message: "Backup needs attention", source: "wiki-edition-build", runId: "test" };
const delivered = '{"ok":true,"status":"delivered","guid":"fixture"}';

describe("notifyJoel", () => {
  test("only a matching exit and receipt count; no replay after an ambiguous attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-notice-"));
    try {
      for (const [i, result] of [
        { code: 0, stdout: '{"ok":true,"status":"delivered","guid":" "}' },
        { code: 3, stdout: delivered },
        { code: null, stdout: "private stderr" },
        { code: 1, stdout: '{"ok":false,"status":"not sent"}' },
      ].entries()) {
        const execute = mock(async () => result);
        const page = () => notifyJoel({ ...input, runId: String(i) }, execute, dir);
        await expect(page()).rejects.toThrow(result.code === 1 ? "not sent" : "unknown");
        await expect(page()).rejects.toThrow("already attempted");
        expect(execute).toHaveBeenCalledTimes(1);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("a proven safe refusal releases the claim for the build retry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-notice-"));
    try {
      const page = mock(async () => ({
        code: 1, stdout: '{"ok":false,"status":"not sent","safeToRetry":true}',
      }));
      await expect(notifyJoel(input, page, dir)).rejects.toThrow("not sent");
      await notifyJoel(input, async () => ({ code: 0, stdout: delivered }), dir);
      await expect(notifyJoel(input, page, dir)).rejects.toThrow("already attempted");
      expect(page).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("signs the notice and redacts paths before dispatch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-notice-"));
    const execute = mock(async (_args: string[]) => ({ code: 0, stdout: delivered }));
    try {
      await notifyJoel({
        ...input,
        message: "fix the storage `/volume/private/snapshots` and C:\\private\\dump.rdb",
      }, execute, dir);
    } finally {
      rmSync(dir, { recursive: true });
    }
    const args = execute.mock.calls[0]![0];
    expect(args.slice(1, 5)).toEqual(["--as", "joelclaw/wiki-notices", "--kind", "needs_joel"]);
    expect(args.at(-1)).toBe(
      "fix the storage snapshots and dump.rdb",
    );
    expect(redactJoelMessage("fix ~/private/storage and ../private/snapshots")).toBe(
      "fix storage and snapshots",
    );
    expect(
      redactJoelMessage("system/backup.typesense attempt: 1/10 storage/snapshot failure"),
    ).toBe("system/backup.typesense attempt: 1/10 storage/snapshot failure");
    expect(redactJoelMessage('fix "/volume/private directory/dump.rdb".')).toBe("fix dump.rdb.");
    expect(
      redactJoelMessage(
        "host=fixture-node ssh user@fixture-node on fixture-node failed fixture-node:/volume/private/dump.rdb",
      ),
    ).toBe("host=[host] ssh [host] on [host] failed [host]:dump.rdb");
    expect(redactJoelMessage("a".repeat(2_000))).toHaveLength(1_500);
    expect(
      redactJoelMessage(
        "https://example.invalid/private node.example.invalid 192.0.2.1 [2001:db8::1]",
      ),
    ).toBe("[address] [host] [address] [address]");
  });
});
