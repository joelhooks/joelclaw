import { describe, expect, test } from "bun:test";
import type { IncidentLatch } from "@joelclaw/incident-latch";
import { Effect } from "effect";
import {
  assessStartupBudget,
  type CaptureSegment,
  classifySearchProjection,
  detectCaptureGrowth,
  parseStartupBudgetMs,
  checkHardAlert,
  deliverHardAlert,
  sendHardAlert,
  stableAlertId,
} from "./search-maintenance";

const alwaysOpenLatch: IncidentLatch = {
  check: (key, options) => Effect.succeed({
    key,
    speak: true,
    kind: "first",
    attempt: 1,
    firstSeenAt: 100,
    checkedAt: 100,
    quietWindowMs: options.quietWindowMs,
    attemptCap: options.attemptCap,
    latchAvailable: true,
    detail: null,
  }),
  resolve: (key, options) => Effect.succeed({
    key,
    resolved: true,
    speakAllClear: options?.allClear === true,
    resolvedAt: 100,
    latchAvailable: true,
    detail: null,
  }),
};

function latchWith(kind: "repeat-silenced" | "final-notice"): IncidentLatch {
  return {
    ...alwaysOpenLatch,
    check: (key, options) => Effect.succeed({
      key,
      speak: kind === "final-notice",
      kind,
      attempt: 3,
      firstSeenAt: 100,
      checkedAt: 300,
      quietWindowMs: options.quietWindowMs,
      attemptCap: options.attemptCap,
      latchAvailable: true,
      detail: null,
    }),
  };
}

const first: CaptureSegment = {
  runId: "run-a",
  sourceIdentity: `sha256:${"a".repeat(64)}`,
  fromOffset: 100,
  toOffset: 200,
  jsonlSha256: "hash-a",
};

const growing: CaptureSegment = {
  runId: "run-b",
  sourceIdentity: first.sourceIdentity,
  fromOffset: 100,
  toOffset: 300,
  jsonlSha256: "hash-b",
};

describe("capture growth detection", () => {
  test("detects overlapping byte ranges under distinct Run IDs", () => {
    expect(detectCaptureGrowth(growing, [first])).toMatchObject({
      current: growing,
      overlapping: first,
      overlapBytes: 100,
    });
  });

  test("ignores the same Run, another source, and adjacent ranges", () => {
    expect(detectCaptureGrowth(first, [{ ...growing, runId: first.runId }])).toBeNull();
    expect(detectCaptureGrowth(first, [{ ...growing, sourceIdentity: `sha256:${"b".repeat(64)}` }])).toBeNull();
    expect(detectCaptureGrowth(first, [{ ...growing, fromOffset: 200, toOffset: 300 }])).toBeNull();
  });
});

describe("search startup budgets", () => {
  test("accepts only a complete safe integer budget", () => {
    expect(parseStartupBudgetMs("120000")).toBe(120_000);
    expect(parseStartupBudgetMs("30000")).toBe(60_000);
    expect(parseStartupBudgetMs("120000oops")).toBe(900_000);
    expect(parseStartupBudgetMs("9007199254740992")).toBe(900_000);
    expect(parseStartupBudgetMs("garbage")).toBe(900_000);
  });

  test("starts an outage clock, crosses once, and clears on recovery", () => {
    const started = assessStartupBudget({
      target: "typesense:process",
      engine: "typesense",
      healthy: false,
      checkedAt: 1_000,
      budgetMs: 60_000,
      previous: null,
    });
    expect(started).toMatchObject({ exceeded: false, shouldAlert: false, unavailableSince: 1_000 });

    const exceeded = assessStartupBudget({
      target: "typesense:process",
      engine: "typesense",
      healthy: false,
      checkedAt: 61_000,
      budgetMs: 60_000,
      previous: started.nextState,
    });
    expect(exceeded).toMatchObject({ exceeded: true, shouldAlert: true, unavailableForMs: 60_000 });

    const repeated = assessStartupBudget({
      target: "typesense:process",
      engine: "typesense",
      healthy: false,
      checkedAt: 121_000,
      budgetMs: 60_000,
      previous: exceeded.nextState,
    });
    expect(repeated).toMatchObject({ exceeded: true, shouldAlert: false });

    const recovered = assessStartupBudget({
      target: "typesense:process",
      engine: "typesense",
      healthy: true,
      checkedAt: 122_000,
      budgetMs: 60_000,
      previous: repeated.nextState,
    });
    expect(recovered).toMatchObject({ exceeded: false, nextState: null });
  });
});

describe("search health projection", () => {
  test("reports freshness and raw source provenance", () => {
    const observedAt = Date.parse("2026-07-20T03:00:00.000Z");
    const endedAt = observedAt - 5_000;
    const result = classifySearchProjection({
      run_id: "run-1",
      started_at: endedAt - 1_000,
      ended_at: endedAt,
      jsonl_path: "/fixtures/run-1.jsonl",
      jsonl_sha256: "sha-1",
      source_identity: first.sourceIdentity,
      from_offset: 10,
      to_offset: 20,
    }, observedAt);

    expect(result).toMatchObject({
      ok: true,
      freshness: { ageMs: 5_000 },
      provenance: {
        engine: "sqlite",
        index: "sessions.db",
        sourceOfTruth: "raw-run-jsonl",
        runId: "run-1",
        fromOffset: 10,
        toOffset: 20,
      },
    });
  });
});

describe("hard alert delivery", () => {
  test("Rat King emits the hard-alert telemetry and reports acceptance, not delivery", async () => {
    const events: unknown[] = [];
    const options = {
      eventId: "fixture-alert",
      source: "fixture",
      latchKey: "fixture",
      quietWindowMs: 60_000,
      attemptCap: 3,
      latch: alwaysOpenLatch,
      emitEvent: async (event: unknown) => {
        events.push(event);
      },
    };
    await expect(checkHardAlert(options)).resolves.toMatchObject({ speak: true });
    await expect(deliverHardAlert({ ...options, deliver: async () => undefined })).resolves.toEqual(
      { accepted: true },
    );
    expect(events).toEqual([
      expect.objectContaining({
        action: "alert.latch.checked",
        metadata: expect.objectContaining({ eventId: "fixture-alert", alertSource: "fixture" }),
      }),
      expect.objectContaining({
        action: "alert.receipt.unconfirmed",
        metadata: expect.objectContaining({ eventId: "fixture-alert", accepted: true }),
      }),
    ]);
    const failure = new Error("Rat King refused the send");
    await expect(
      deliverHardAlert({
        ...options,
        deliver: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(events).toHaveLength(2);
  });

  test("uses notify alert and waits for terminal delivery", async () => {
    const commands: readonly string[][] = [];
    await sendHardAlert({
      eventId: "fixture-alert",
      source: "fixture",
      message: "fixture message",
      latchKey: "fixture",
      quietWindowMs: 60_000,
      attemptCap: 3,
      latch: alwaysOpenLatch,
      emitEvent: async () => undefined,
      runCommand: async (args) => {
        (commands as string[][]).push([...args]);
        const result = args[2] === "send"
          ? { eventId: "fixture-alert" }
          : { deliveryState: "confirmed", platformMessageId: "telegram-1" };
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
      },
    });

    expect(commands[0]).toEqual([
      "joelclaw", "notify", "send", "--kind", "alert", "--priority", "high",
      "--source", "fixture", "--event-id", "fixture-alert", "fixture message",
    ]);
    expect(commands[1]).toEqual([
      "joelclaw", "notify", "wait", "fixture-alert", "--source", "fixture", "--timeout", "15s",
    ]);
  });

  test("does not invoke notification commands for a silenced repeat", async () => {
    const receipt = await sendHardAlert({
      eventId: "fixture-alert",
      source: "fixture",
      message: "fixture message",
      latchKey: "fixture",
      quietWindowMs: 60_000,
      attemptCap: 3,
      latch: latchWith("repeat-silenced"),
      emitEvent: async () => undefined,
      runCommand: async () => {
        throw new Error("must not send");
      },
    });

    expect(receipt).toMatchObject({
      sent: false,
      receiptDetail: "silenced by incident latch",
      latch: { kind: "repeat-silenced", attempt: 3 },
    });
  });

  test("adds the required final notice and uses a distinct event id", async () => {
    const commands: string[][] = [];
    const finalEventId = stableAlertId("fixture-alert:final-notice");
    const receipt = await sendHardAlert({
      eventId: "fixture-alert",
      source: "fixture",
      message: "fixture message",
      latchKey: "fixture",
      quietWindowMs: 60_000,
      attemptCap: 3,
      latch: latchWith("final-notice"),
      emitEvent: async () => undefined,
      runCommand: async (args) => {
        commands.push([...args]);
        const result = args[2] === "send"
          ? { eventId: finalEventId }
          : { deliveryState: "confirmed", platformMessageId: "telegram-final" };
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
      },
    });

    expect(commands[0]).toContain(finalEventId);
    expect(commands[0]?.at(-1)).toBe(
      "fixture message\nStill broken. Alert cap reached; stopped trying until recovery.",
    );
    expect(receipt).toMatchObject({ sent: true, latch: { kind: "final-notice" } });
  });

  test("receipt timeout does not throw after a successful send", async () => {
    const receipt = await sendHardAlert({
      eventId: "fixture-alert",
      source: "fixture",
      message: "fixture message",
      latchKey: "fixture",
      quietWindowMs: 60_000,
      attemptCap: 3,
      latch: alwaysOpenLatch,
      emitEvent: async () => undefined,
      runCommand: async (args) => {
        if (args[2] === "send") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, result: { eventId: "fixture-alert" } }),
            stderr: "",
          };
        }
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { code: "NOTIFY_TERMINAL_RECEIPT_TIMEOUT" },
          }),
          stderr: "",
        };
      },
    });

    expect(receipt.sent).toBe(true);
    expect(receipt.receiptConfirmed).toBe(false);
    expect(receipt.receiptDetail).toContain("notify wait");
  });
});
