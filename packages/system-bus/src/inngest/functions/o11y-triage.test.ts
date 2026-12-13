import { beforeEach, describe, expect, mock, test } from "bun:test";
import { InngestTestEngine } from "@inngest/test";
import type { OtelEvent } from "../../observability/otel-event";

const emittedEvents: Array<Record<string, any>> = [];
const gatewayEvents: Array<Record<string, any>> = [];

const tier1Event: OtelEvent = {
  id: "evt-o11y-tier1",
  timestamp: Date.now(),
  sessionId: "test-session",
  systemId: "panda",
  level: "error",
  source: "worker",
  component: "triage-test",
  action: "probe.emit",
  success: false,
  error: "probe transient failure",
  metadata: {},
};

const tier3Event: OtelEvent = {
  id: "evt-o11y-tier3",
  timestamp: Date.now(),
  sessionId: "test-session",
  systemId: "panda",
  level: "fatal",
  source: "worker",
  component: "tier3-test",
  action: "pipeline.stalled",
  success: false,
  error: "RUN_FAILED",
  metadata: {
    runId: "01RUNTEST",
  },
};

let mockScannedEvents: OtelEvent[] = [tier1Event];
let mockScanError: Error | null = null;
let mockTier1: OtelEvent[] = [tier1Event];
let mockTier2: OtelEvent[] = [];
let mockTier3: OtelEvent[] = [];

mock.module("node:child_process", () => ({
  execSync: () => "",
}));

let emitRejects = false;

mock.module("../../observability/emit", () => ({
  emitOtelEvent: async (event: Record<string, any>) => {
    emittedEvents.push(event);
    if (emitRejects) throw new Error("telemetry down");
  },
}));

mock.module("../../observability/triage", () => ({
  scanRecentFailures: async () => {
    if (mockScanError) throw mockScanError;
    return mockScannedEvents;
  },
  triageFailures: async () => ({
    tier1: mockTier1,
    tier2: mockTier2,
    tier3: mockTier3,
    unmatchedTier2: [],
  }),
  classifyWithLLM: async () => [],
}));

mock.module("../../memory/context-prefetch", () => ({
  prefetchMemoryContext: async () => "",
}));

mock.module("../../lib/typesense", () => ({
  search: async () => ({ found: 0, hits: [] }),
}));

mock.module("./agent-loop/utils", () => ({
  pushGatewayEvent: async (event: Record<string, unknown>) => {
    gatewayEvents.push(event as Record<string, any>);
    return { id: "evt-test" };
  },
}));

describe("o11y triage runbook metadata", () => {
  beforeEach(() => {
    emittedEvents.length = 0;
    gatewayEvents.length = 0;

    mockScannedEvents = [tier1Event];
    mockScanError = null;
    mockTier1 = [tier1Event];
    mockTier2 = [];
    mockTier3 = [];
  });

  test("registers singleton skip so duplicate scans do not pile up queued runs", async () => {
    const { o11yTriage } = await import("./o11y-triage");
    const opts = (o11yTriage as any).opts;

    expect(opts?.singleton).toEqual({ key: '"global"', mode: "skip" });
  });

  test("emits auto_fix.applied with runbookCode and recoverCommand metadata", async () => {
    const { o11yTriage } = await import("./o11y-triage");

    const engine = new InngestTestEngine({
      function: o11yTriage as any,
      events: [
        {
          name: "inngest/scheduled.timer",
          data: { cron: "TZ=America/Los_Angeles */15 * * * *" },
        } as any,
      ],
    });

    await engine.execute();

    const autoFixApplied = emittedEvents.find((event) => event.action === "auto_fix.applied");

    expect(autoFixApplied).toBeTruthy();
    expect(autoFixApplied?.metadata?.runbookCode).toBe("NO_ACTIVE_LOOP");
    expect(autoFixApplied?.metadata?.recoverCommand).toBe(
      "joelclaw recover NO_ACTIVE_LOOP --phase diagnose"
    );
    expect(Array.isArray(autoFixApplied?.metadata?.runbookCommands)).toBe(true);
    expect(autoFixApplied?.metadata?.runbookCommands?.length).toBeGreaterThan(0);
  });

  test("logs tier3 escalations without Telegram, Todoist, or codex by default", async () => {
    mockScannedEvents = [tier3Event];
    mockTier1 = [];
    mockTier2 = [];
    mockTier3 = [tier3Event];

    const { o11yTriage } = await import("./o11y-triage");

    const engine = new InngestTestEngine({
      function: o11yTriage as any,
      events: [
        {
          name: "inngest/scheduled.timer",
          data: { cron: "TZ=America/Los_Angeles */15 * * * *" },
        } as any,
      ],
    });

    await engine.execute();

    const escalated = emittedEvents.find((event) => event.action === "triage.escalated");
    expect(escalated).toBeTruthy();
    expect(escalated?.metadata?.runbookCode).toBe("RUN_FAILED");
    expect(escalated?.metadata?.runbookPhase).toBe("diagnose");
    expect(escalated?.metadata?.recoverCommand).toBe(
      "joelclaw recover RUN_FAILED --phase diagnose"
    );
    expect(Array.isArray(escalated?.metadata?.runbookCommands)).toBe(true);
    expect(escalated?.metadata?.runbookCommands?.length).toBeGreaterThan(0);

    const suppressed = emittedEvents.find((event) => event.action === "triage.operator_action_suppressed");
    expect(suppressed).toBeTruthy();
    expect(suppressed?.metadata?.runbookCode).toBe("RUN_FAILED");
    expect(suppressed?.metadata?.recoverCommand).toBe(
      "joelclaw recover RUN_FAILED --phase diagnose"
    );

    const telegramSent = emittedEvents.find((event) => event.action === "triage.telegram_sent");
    expect(telegramSent).toBeFalsy();

    const alertEvent = gatewayEvents.find((event) => event.type === "alert");
    expect(alertEvent).toBeFalsy();
    expect(escalated?.metadata?.taskId).toBeNull();
    expect(escalated?.metadata?.codexDispatched).toBe(false);
  });

  test("skips the scan with one warning when the Typesense OTEL collection is gone", async () => {
    mockScanError = new Error('Typesense search failed (404): {"message":"Collection not found"}');
    const { o11yTriage } = await import("./o11y-triage");

    const execution = await new InngestTestEngine({
      function: o11yTriage as any,
      events: [{ name: "check/o11y-triage.requested", data: {} } as any],
    }).execute();

    expect(execution.error).toBeUndefined();
    expect(execution.result).toEqual({
      skipped: "otel-collection-missing",
      collection: "otel_events",
      scanned: 0,
    });
    expect(emittedEvents).toEqual([
      expect.objectContaining({ level: "warn", action: "triage.scan_skipped" }),
    ]);
  });

  test("still fails the scan on other Typesense errors", async () => {
    mockScanError = new Error("Typesense search failed (503): upstream unavailable");
    const { o11yTriage } = await import("./o11y-triage");

    const execution = await new InngestTestEngine({
      function: o11yTriage as any,
      events: [{ name: "check/o11y-triage.requested", data: {} } as any],
    }).execute();

    expect(execution.result).toBeUndefined();
    expect(String((execution.error as Error | undefined)?.message)).toContain("(503)");
  });

  test("still fails when a non-404 error body only quotes the missing-collection text", async () => {
    mockScanError = new Error(
      'Typesense search failed (500): {"message":"proxy saw (404): Collection not found upstream"}',
    );
    const { o11yTriage } = await import("./o11y-triage");

    const execution = await new InngestTestEngine({
      function: o11yTriage as any,
      events: [{ name: "check/o11y-triage.requested", data: {} } as any],
    }).execute();

    expect(execution.result).toBeUndefined();
    expect(String((execution.error as Error | undefined)?.message)).toContain("(500)");
  });

  test("a rejected warning does not fail the skip", async () => {
    mockScanError = new Error('Typesense search failed (404): {"message":"Collection not found"}');
    emitRejects = true;
    try {
      const { o11yTriage } = await import("./o11y-triage");
      const execution = await new InngestTestEngine({
        function: o11yTriage as any,
        events: [{ name: "check/o11y-triage.requested", data: {} } as any],
      }).execute();

      expect(execution.error).toBeUndefined();
      expect(execution.result).toMatchObject({ skipped: "otel-collection-missing" });
    } finally {
      emitRejects = false;
    }
  });

  test("replays an old memoized scan array as events", async () => {
    mockScanError = new Error("scan must not run on replay");
    const { o11yTriage } = await import("./o11y-triage");

    const execution = await new InngestTestEngine({
      function: o11yTriage as any,
      events: [{ name: "check/o11y-triage.requested", data: {} } as any],
      steps: [{ id: "scan", handler: () => [tier1Event] }],
    }).execute();

    expect(execution.error).toBeUndefined();
    expect(execution.result).toMatchObject({ scanned: 1, tier1: 1 });
  });
});
