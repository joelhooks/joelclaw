import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { notifyJoel, redactJoelMessage } from "./notify-joel";

const input = {
  kind: "needs_joel" as const,
  message: "Backup needs attention",
  source: "fixture-source",
};
const delivered = '{"ok":true,"status":"delivered","guid":"fixture"}';
const previousName = process.env.RATKING_NAME;
beforeEach(() => {
  process.env.RATKING_NAME = "fixture/sender";
});
afterEach(() => {
  if (previousName === undefined) delete process.env.RATKING_NAME;
  else process.env.RATKING_NAME = previousName;
});

describe("notifyJoel", () => {
  test("only a matching exit and receipt count as delivered", async () => {
    for (const result of [
      { code: 0, stdout: '{"ok":true,"status":"delivered","guid":" "}' },
      { code: 3, stdout: delivered },
      { code: null, stdout: "private stderr" },
      { code: 1, stdout: '{"ok":false,"status":"not sent"}' },
    ]) {
      const execute = mock(async () => result);
      await expect(notifyJoel(input, execute)).rejects.toThrow(
        result.code === 1 ? "not sent" : "unknown",
      );
      expect(execute).toHaveBeenCalledTimes(1);
    }
    await expect(
      notifyJoel(input, async () => ({ code: 0, stdout: delivered })),
    ).resolves.toBeUndefined();
  });

  test("refuses to send without a sender name", async () => {
    process.env.RATKING_NAME = "off";
    const execute = mock(async () => ({ code: 0, stdout: delivered }));
    await expect(notifyJoel(input, execute)).rejects.toThrow("no sender");
    expect(execute).not.toHaveBeenCalled();
  });

  test("signs the notice and redacts paths before dispatch", async () => {
    const execute = mock(async (_args: string[]) => ({ code: 0, stdout: delivered }));
    await notifyJoel(
      {
        ...input,
        message: "fix the storage `/volume/private/snapshots` and C:\\private\\dump.rdb",
      },
      execute,
    );
    const args = execute.mock.calls[0]![0];
    expect(args.slice(1, 5)).toEqual(["--as", "fixture/sender", "--kind", "needs_joel"]);
    expect(args.at(-1)).toBe("fix the storage snapshots and dump.rdb");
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
