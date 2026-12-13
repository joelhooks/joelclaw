import { describe, expect, test } from "bun:test";
import { InngestTestEngine } from "@inngest/test";
import type {
  MaterializeMessageEventReceipt,
  MessageEventDocument,
} from "@joelclaw/message-event-log";
import { createMessageEventConsumerFunction } from "./message-event-consumer";

const event = {
  id: "message-event-consume:fixture-1",
  name: "message/event.consume.requested",
  data: { reason: "test" },
} as any;

const pendingEvent: MessageEventDocument = {
  _id: "fixture-1",
  _creationTime: 1,
  schemaVersion: 1,
  sequence: 1,
  semanticKey: "proof:fixture-1",
  kind: "message.requested",
  source: "proof",
  payload: { proof: true },
  occurredAt: 1,
  recordedAt: 2,
  flowId: "flow-proof-1",
};

describe("message event consumer", () => {
  test("tails Convex and acknowledges only after the view mutation returns", async () => {
    const calls: Array<{ eventId: string; inngestEventId: string }> = [];
    const receipt: MaterializeMessageEventReceipt = {
      eventId: "fixture-1",
      deduplicated: false,
      flowView: true,
      platformView: false,
      terminalView: false,
      actionView: false,
    };
    const fn = createMessageEventConsumerFunction({
      pending: async () => [pendingEvent],
      materialize: async (input) => {
        calls.push(input);
        return receipt;
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(calls).toEqual([
      {
        eventId: "fixture-1",
        inngestEventId: "message-event-consume:fixture-1:fixture-1",
      },
    ]);
    expect(execution.result).toEqual({
      scanned: 1,
      materialized: 1,
      deduplicated: 0,
      eventIds: ["fixture-1"],
    });
  });

  test("reports a replay receipt without changing a view twice", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const fn = createMessageEventConsumerFunction({
      pending: async () => [pendingEvent],
      materialize: async () => ({
        eventId: "fixture-1",
        deduplicated: true,
        flowView: false,
        platformView: false,
        terminalView: false,
        actionView: false,
      }),
      emit: async (input) => {
        emitted.push(input as Record<string, unknown>);
        return { stored: true };
      },
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.result).toMatchObject({ deduplicated: 1, materialized: 0 });
    expect(emitted).toEqual([
      expect.objectContaining({ action: "message.event.replay_deduplicated" }),
    ]);
  });

  test("does no work when the cursor has no pending events", async () => {
    let materializeCalls = 0;
    const fn = createMessageEventConsumerFunction({
      pending: async () => [],
      materialize: async () => {
        materializeCalls += 1;
        throw new Error("must not run");
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(materializeCalls).toBe(0);
    expect(execution.result).toEqual({
      scanned: 0,
      materialized: 0,
      deduplicated: 0,
      eventIds: [],
    });
  });

  test("skips with one warning while the message-event log is unreachable", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    let pendingCalls = 0;
    const refused = Object.assign(new Error("Message event log pending failed"), {
      cause: Object.assign(new TypeError("ECONNREFUSED: Unable to connect"), {
        code: "ECONNREFUSED",
      }),
    });
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        pendingCalls += 1;
        throw refused;
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async (input) => {
        emitted.push(input as Record<string, unknown>);
        return { stored: true };
      },
    });

    const first = await new InngestTestEngine({ function: fn as any, events: [event] }).execute();
    const second = await new InngestTestEngine({ function: fn as any, events: [event] }).execute();

    for (const execution of [first, second]) {
      expect(execution.error).toBeUndefined();
      expect(execution.result).toMatchObject({
        skipped: "message-event-log unavailable",
        scanned: 0,
        materialized: 0,
        eventIds: [],
      });
    }
    expect(pendingCalls).toBe(1);
    expect(emitted).toEqual([
      expect.objectContaining({
        level: "warn",
        action: "message.event.dependency_unavailable",
        metadata: expect.objectContaining({ operation: "pending" }),
      }),
    ]);
  });

  test("stops the batch as a skip when the log drops during materialize", async () => {
    const fn = createMessageEventConsumerFunction({
      pending: async () => [pendingEvent],
      materialize: async () => {
        throw new TypeError(
          "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
        );
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.error).toBeUndefined();
    expect(execution.result).toMatchObject({
      skipped: "message-event-log unavailable",
      reason: "message-event log materialize unavailable",
      scanned: 1,
      materialized: 0,
    });
  });

  test("still fails on errors that are not about reaching the log", async () => {
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        throw new Error("schema validation failed");
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.result).toBeUndefined();
    expect(String((execution.error as Error | undefined)?.message)).toContain(
      "schema validation failed",
    );
  });

  test("reports finished work when the log drops after the first item", async () => {
    const secondEvent: MessageEventDocument = { ...pendingEvent, _id: "fixture-2", sequence: 2 };
    const attempted: string[] = [];
    const fn = createMessageEventConsumerFunction({
      pending: async () => [pendingEvent, secondEvent],
      materialize: async (input) => {
        attempted.push(input.eventId);
        if (input.eventId === "fixture-2") {
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        }
        return {
          eventId: input.eventId,
          deduplicated: false,
          flowView: true,
          platformView: false,
          terminalView: false,
          actionView: false,
        };
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.error).toBeUndefined();
    expect(attempted).toEqual(["fixture-1", "fixture-2"]);
    // fixture-2 was never acknowledged, so the log keeps it pending for the next run.
    expect(execution.result).toMatchObject({
      skipped: "message-event-log unavailable",
      reason: "message-event log materialize unavailable",
      scanned: 2,
      materialized: 1,
      deduplicated: 0,
      eventIds: ["fixture-1"],
    });
  });

  test("starts the latch window when a slow failure surfaces, not when the call began", async () => {
    let failedAtMs = 0;
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        failedAtMs = Date.now();
        throw Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" });
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    const retryAtMs = Date.parse((execution.result as { retryAt: string }).retryAt);
    expect(retryAtMs).toBeGreaterThanOrEqual(failedAtMs + 5 * 60_000);
  });

  test("still fails on a bare 5xx with no connection evidence", async () => {
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        throw Object.assign(new Error("Message event log pending failed"), {
          cause: Object.assign(new Error("Service Unavailable"), { status: 503 }),
        });
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.result).toBeUndefined();
    expect(String((execution.error as Error | undefined)?.message)).toContain("pending failed");
  });

  test("still fails on a server error that names the deployment address", async () => {
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        throw Object.assign(new Error("Message event log pending failed"), {
          cause: new Error("Server error: deployment address already registered"),
        });
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async () => ({ stored: true }),
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.result).toBeUndefined();
    expect(String((execution.error as Error | undefined)?.message)).toContain("pending failed");
  });

  test("a rejected warning does not fail the skip", async () => {
    const fn = createMessageEventConsumerFunction({
      pending: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      },
      materialize: async () => {
        throw new Error("must not run");
      },
      emit: async () => {
        throw new Error("telemetry down");
      },
    });

    const execution = await new InngestTestEngine({
      function: fn as any,
      events: [event],
    }).execute();

    expect(execution.error).toBeUndefined();
    expect(execution.result).toMatchObject({ skipped: "message-event-log unavailable" });
  });
});
