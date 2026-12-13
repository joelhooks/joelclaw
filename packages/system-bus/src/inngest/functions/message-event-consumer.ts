import {
  getMessageEventLogClient,
  type MaterializeMessageEventReceipt,
  MESSAGE_EVENT_CONSUME_REQUESTED,
  type MessageEventDocument,
} from "@joelclaw/message-event-log";
import { emitOtelEvent } from "../../observability/emit";
import { inngest } from "../client";

const MESSAGE_EVENT_LOG_LATCH_MS = 5 * 60_000;
const MESSAGE_EVENT_LOG_SKIPPED = "message-event-log unavailable";
// Connection-class evidence only. A bare HTTP status or a server message is not
// enough: a log that answered and failed must throw.
const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);
// Exact client-side shapes: Bun's fetch connect failure, and the Convex client's
// own constructor errors when no usable URL is configured.
const UNAVAILABLE_MESSAGES = [
  /^(?:[A-Z]+: )?Unable to connect\. Is the computer able to access the url\?$/u,
  /^Client created with undefined deployment address\./u,
  /^Invalid deployment address: /u,
];

/**
 * True when the error chain shows the message-event log can't be reached at
 * all: a refused, reset, unresolvable or unreachable connection, a connect
 * timeout, or no usable URL configured. A retired deployment falls back to
 * a local URL nothing listens on, so it lands here as a refused connection.
 */
export function messageEventLogUnavailable(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current !== "object") return false;
    const value = current as { cause?: unknown; code?: unknown; message?: unknown };
    if (typeof value.code === "string" && UNAVAILABLE_CODES.has(value.code)) return true;
    if (
      typeof value.message === "string" &&
      UNAVAILABLE_MESSAGES.some((pattern) => pattern.test(value.message as string))
    ) {
      return true;
    }
    current = value.cause;
  }
  return false;
}

export type MessageEventConsumerDependencies = {
  pending: (limit?: number) => Promise<MessageEventDocument[]>;
  materialize: (input: {
    eventId: string;
    inngestEventId: string;
  }) => Promise<MaterializeMessageEventReceipt>;
  emit: (input: Parameters<typeof emitOtelEvent>[0]) => Promise<unknown>;
};

const defaultDependencies: MessageEventConsumerDependencies = {
  pending: (limit) => getMessageEventLogClient().pending(limit),
  materialize: (input) => getMessageEventLogClient().materialize(input),
  emit: emitOtelEvent,
};

export function createMessageEventConsumerFunction(
  dependencies: MessageEventConsumerDependencies = defaultDependencies,
) {
  let latchedUntilMs = 0;
  let latchReason = "";

  return inngest.createFunction(
    {
      id: "message/event-consumer",
      name: "Materialize Message Event Views",
      concurrency: { limit: 1, key: '"message-event-log"' },
    },
    [
      { event: MESSAGE_EVENT_CONSUME_REQUESTED },
      { cron: "* * * * *" },
    ],
    async ({ event, step }) => {
      // Runs inside a step, so a memoized replay never re-emits the warning.
      // The latch is per worker process: while open, runs skip without a call.
      const againstLog = async <T>(
        operation: "pending" | "materialize",
        run: () => Promise<T>,
      ): Promise<T | { unavailable: string; retryAt: string }> => {
        if (Date.now() < latchedUntilMs) {
          return { unavailable: latchReason, retryAt: new Date(latchedUntilMs).toISOString() };
        }
        try {
          const result = await run();
          latchedUntilMs = 0;
          return result;
        } catch (error) {
          if (!messageEventLogUnavailable(error)) throw error;
          // Stamp from when the failure surfaced, so a slow timeout keeps its full window.
          latchedUntilMs = Date.now() + MESSAGE_EVENT_LOG_LATCH_MS;
          latchReason = `message-event log ${operation} unavailable`;
          const retryAt = new Date(latchedUntilMs).toISOString();
          try {
            await dependencies.emit({
              level: "warn",
              source: "worker",
              component: "message-event-consumer",
              action: "message.event.dependency_unavailable",
              success: false,
              error: "message_event_log_unavailable",
              metadata: { dependency: "message-event-log", operation, retryAt },
            });
          } catch {
            // Telemetry being down too must not turn the skip into a failure.
          }
          return { unavailable: latchReason, retryAt };
        }
      };

      const loaded = await step.run("load-pending-message-events", () =>
        againstLog("pending", () => dependencies.pending(50)));
      if (!Array.isArray(loaded)) {
        return {
          skipped: MESSAGE_EVENT_LOG_SKIPPED,
          reason: loaded.unavailable,
          retryAt: loaded.retryAt,
          scanned: 0,
          materialized: 0,
          deduplicated: 0,
          eventIds: [] as string[],
        };
      }
      const pending = loaded as MessageEventDocument[];
      const results: MaterializeMessageEventReceipt[] = [];

      for (const messageEvent of pending) {
        const inngestEventId = `${event.id ?? "cron"}:${messageEvent._id}`;
        const outcome = await step.run(
          `materialize-message-event-${messageEvent._id}`,
          () => againstLog("materialize", () => dependencies.materialize({
            eventId: messageEvent._id,
            inngestEventId,
          })),
        );
        if ("unavailable" in outcome) {
          return {
            skipped: MESSAGE_EVENT_LOG_SKIPPED,
            reason: outcome.unavailable,
            retryAt: outcome.retryAt,
            scanned: pending.length,
            materialized: results.filter((result) => !result.deduplicated).length,
            deduplicated: results.filter((result) => result.deduplicated).length,
            eventIds: results.map((result) => result.eventId),
          };
        }
        const result = outcome as MaterializeMessageEventReceipt;
        results.push(result);

        await step.run(`emit-message-event-receipt-${messageEvent._id}`, () =>
          dependencies.emit({
            level: "info",
            source: "worker",
            component: "message-event-consumer",
            action: result.deduplicated
              ? "message.event.replay_deduplicated"
              : "message.event.materialized",
            success: true,
            metadata: {
              eventId: messageEvent._id,
              semanticKey: messageEvent.semanticKey,
              flowId: messageEvent.flowId ?? null,
              kind: messageEvent.kind,
              schemaVersion: messageEvent.schemaVersion,
              deduplicated: result.deduplicated,
              flowView: result.flowView,
              platformView: result.platformView,
              terminalView: result.terminalView,
              actionView: result.actionView,
            },
          }));
      }

      return {
        scanned: pending.length,
        materialized: results.filter((result) => !result.deduplicated).length,
        deduplicated: results.filter((result) => result.deduplicated).length,
        eventIds: results.map((result) => result.eventId),
      };
    },
  );
}

export const messageEventConsumer = createMessageEventConsumerFunction();
