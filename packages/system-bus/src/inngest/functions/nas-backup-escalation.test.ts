import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as inference from "../../lib/inference";
import * as notification from "../../lib/notify-agent";
import * as telemetry from "../../observability/emit";
import { backupFailureRouter } from "./nas-backup";

afterEach(() => mock.restore());

const handler = (
  backupFailureRouter as unknown as {
    fn: (context: unknown) => Promise<unknown>;
  }
).fn;

function setup(action: "retry" | "escalate", notifyError?: Error) {
  spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
  const infer = spyOn(inference, "infer").mockResolvedValue({
    text: JSON.stringify({
      action,
      reason: "fixture decision",
      routeTo: "system/backup.typesense",
      delayMs: 30_000,
    }),
  } as never);
  const notify = spyOn(notification, "notifyFleetDesk");
  if (notifyError) notify.mockRejectedValue(notifyError);
  else notify.mockResolvedValue(undefined);
  const sendEvent = mock(async (_step: string, _payload: unknown) => ({ ids: ["retry-fixture"] }));
  const steps: string[] = [];
  const context = {
    event: {
      id: "event-backup",
      name: "system/backup.failure.detected",
      data: {
        targetFunctionId: "system/backup.typesense",
        target: "typesense",
        attempt: 100,
        error: "permission denied",
      },
    },
    step: {
      run: async (id: string, operation: () => Promise<unknown>) => {
        steps.push(id);
        return operation();
      },
      sendEvent,
      sleep: mock(async (_step: string, _duration: string) => undefined),
    },
  };
  return { context, notify, sendEvent, steps, infer };
}

describe("backup escalation delivery", () => {
  test("ignores a failure from the retired Redis backup without scheduling or notifying", async () => {
    const { context, infer, notify, sendEvent, steps } = setup("retry");
    context.event.data.targetFunctionId = "system/backup.redis";
    context.event.data.target = "redis";
    await expect(handler(context)).resolves.toEqual({
      status: "skipped",
      reason: "retired_redis_backup",
    });
    expect(infer).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
  });

  test("direct escalation alerts the fleet desk in a durable step", async () => {
    const { context, notify, sendEvent, steps } = setup("escalate");
    await expect(handler(context)).resolves.toMatchObject({ status: "escalated" });
    expect(steps).toEqual(["alert-backup-failure-escalated"]);
    expect(notify).toHaveBeenCalledWith({
      summary: "Typesense backup failure escalated",
      source: "nas-backup-escalation",
      message: expect.stringContaining("Backup failure escalated"),
    });
    expect(sendEvent).not.toHaveBeenCalled();
  });

  test("notification failure propagates out of the step so Inngest retries", async () => {
    const failure = new notification.NotifyAgentError("refused", 2);
    const { context, notify, sendEvent } = setup("escalate", failure);
    await expect(handler(context)).rejects.toBe(failure);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(sendEvent).not.toHaveBeenCalled();
  });

  test("Typesense retries emit a Typesense-only retry payload", async () => {
    const { context, sendEvent, notify } = setup("retry");
    context.event.data.attempt = 0;
    context.event.data.error = "connection timed out";
    await expect(handler(context)).resolves.toMatchObject({
      status: "scheduled",
      targetFunctionId: "system/backup.typesense",
      attempt: 1,
    });
    expect(context.step.sleep).toHaveBeenCalledTimes(1);
    expect(sendEvent).toHaveBeenCalledTimes(1);
    expect(sendEvent).toHaveBeenCalledWith("request-backup-retry", {
      name: "system/backup.retry.requested",
      data: expect.objectContaining({
        target: "typesense",
        targetFunctionId: "system/backup.typesense",
        error: "connection timed out",
        attempt: 1,
        nextAttempt: 1,
        decision: expect.objectContaining({ action: "retry", routeTo: "system/backup.typesense" }),
      }),
    });
    expect(notify).not.toHaveBeenCalled();
  });

  // Enable the existing model-router switch to reach its retry-budget guard.
  // Inference remains mocked; no model, webhook, or Redis is contacted.
  test.skipIf(process.env.JOELCLAW_BACKUP_FAILURE_MODEL_ROUTER !== "1")(
    "retry-budget escalation uses its distinct source and also propagates delivery failure",
    async () => {
      const { context, notify, sendEvent, steps, infer } = setup("retry");
      await expect(handler(context)).resolves.toMatchObject({ status: "escalated" });
      expect(infer).toHaveBeenCalled();
      expect(steps).toEqual(["alert-backup-retry-budget-exceeded"]);
      expect(notify).toHaveBeenCalledWith({
        summary: "Typesense backup retry budget exhausted",
        source: "nas-backup-retry-budget",
        message: expect.stringContaining("Backup retry budget exhausted"),
      });
      const failure = new notification.NotifyAgentError("exit_failed", 1);
      notify.mockRejectedValue(failure);
      await expect(handler(context)).rejects.toBe(failure);
      expect(sendEvent).not.toHaveBeenCalled();
    },
  );
});
