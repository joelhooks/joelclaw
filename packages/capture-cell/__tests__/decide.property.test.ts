import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { backoffMs, decide, MAX_ATTEMPTS, MAX_BACKOFF_MS } from "../src/decide";
import {
  STEPS,
  type CellEvent,
  type OwedMarkerState,
  type RunState,
  type Step,
} from "../src/types";
import { capturedPayload, OBSERVED_APPENDED, SOURCE } from "./fixtures";

const attempts = fc.oneof(fc.nat(16), fc.nat(Number.MAX_SAFE_INTEGER - 2));
const now = fc.nat(Number.MAX_SAFE_INTEGER - MAX_BACKOFF_MS);
const stepArb = fc.constantFrom(...STEPS);
const failureArb = fc.record({
  class: fc.constantFrom("transient" as const, "deterministic" as const),
  reason: fc.string(),
});

const eventArb = fc.oneof(
  fc.record({ type: fc.constant("captured" as const), writer: fc.boolean() }),
  fc.record({
    type: fc.constant("step_succeeded" as const),
    step: fc.constant("append" as const),
    mode: fc.constantFrom("cell" as const, "shadow" as const),
  }),
  fc.constant({ type: "step_succeeded", step: "otel" } as const),
  fc.record({ type: fc.constant("step_failed" as const), step: stepArb, failure: failureArb }),
  fc.constant({ type: "replayed" } as const),
);

const inputs = fc
  .record({
    event: eventArb,
    runId: fc.uuid(),
    sourceIdentity: fc.option(fc.constant(SOURCE), { nil: undefined }),
    at: now,
    writer: fc.option(fc.boolean(), { nil: undefined }),
    alreadyCaptured: fc.boolean(),
    hasVerdict: fc.boolean(),
    markers: fc.uniqueArray(
      fc.tuple(
        stepArb,
        fc.record({ attempts, state: fc.constantFrom("owed" as const, "dead" as const) }),
      ),
      { selector: ([key]) => key, maxLength: STEPS.length },
    ),
    pending: fc.subarray([...STEPS]),
    observation: fc.record({
      observed: fc.constantFrom(
        "appended" as const,
        "already_indexed" as const,
        "conflict" as const,
      ),
      chunk_count: fc.nat(),
      turn_count: fc.nat(),
      duration_ms: fc.nat(),
    }),
  })
  .map((sample) => {
    const { runId, at } = sample;
    const payload = capturedPayload(
      runId,
      sample.sourceIdentity === undefined ? {} : { source_identity: sample.sourceIdentity },
    );
    const observation = { ...OBSERVED_APPENDED, ...sample.observation };
    const state: RunState = {
      captured: sample.alreadyCaptured
        ? {
            payload,
            session_key: payload.source_identity ?? runId,
            ...(sample.writer === undefined ? {} : { writer: sample.writer }),
          }
        : null,
      owed: new Map(sample.markers),
      verdict: sample.hasVerdict
        ? { ...observation, run_id: runId, verdict: observation.observed, decided_at: at }
        : null,
      otelPending: new Set(sample.pending),
    };
    const shape = sample.event;
    const event: CellEvent =
      shape.type === "captured"
        ? { ...shape, payload, at }
        : shape.type === "step_succeeded" && shape.step === "append"
          ? { ...shape, run_id: runId, observation, at }
          : { ...shape, run_id: runId, at };
    return { state, event };
  });

const runs = { numRuns: 250 };

const retryableFailureInputs = fc.tuple(stepArb, fc.nat(MAX_ATTEMPTS - 2), now);

function owedFailure(key: Step, previous: number, at: number, runId = "run") {
  const state: RunState = {
    captured: { session_key: runId, payload: capturedPayload(runId), writer: true },
    owed: new Map([[key, { state: "owed", attempts: previous }]]),
    verdict: null,
    otelPending: new Set(),
  };
  const event = {
    type: "step_failed",
    run_id: runId,
    step: key,
    failure: { class: "transient", reason: "busy" },
    at,
  } satisfies CellEvent;
  return { state, event };
}

describe("capture-cell backoff properties", () => {
  test("delay never decreases between successive attempts", () => {
    fc.assert(
      fc.property(attempts, (previous) => {
        expect(backoffMs(previous + 2)).toBeGreaterThanOrEqual(backoffMs(previous + 1));
      }),
      runs,
    );
  });

  test("delay stays between zero and the cap", () => {
    fc.assert(
      fc.property(
        attempts.map((previous) => previous + 1),
        (attempt) => {
          const delay = backoffMs(attempt);
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThanOrEqual(MAX_BACKOFF_MS);
        },
      ),
      runs,
    );
  });
});

describe("capture-cell decide properties", () => {
  test("returns the same decision for equal inputs without throwing or mutating them", () => {
    fc.assert(
      fc.property(inputs, (input) => {
        const first = structuredClone(input);
        const second = structuredClone(input);
        const decision = decide(first.state, first.event);
        expect(Array.isArray(decision.facts)).toBe(true);
        expect(Array.isArray(decision.owed)).toBe(true);
        expect(first).toEqual(input);
        const snapshot = structuredClone(decision);
        expect(decide(second.state, second.event)).toEqual(snapshot);
        expect(second).toEqual(input);
      }),
      runs,
    );
  });

  test("late step outcomes make no changes for a dead or settled marker", () => {
    const terminal = fc.tuple(stepArb, fc.boolean(), attempts, now, failureArb, fc.boolean());
    fc.assert(
      fc.property(terminal, ([key, dead, previous, at, failure, hasVerdict]) => {
        // The store represents a settled step by deleting its marker. An explicit
        // replay (or a shadow-to-writer adoption) can legitimately revive it.
        const runId = "run";
        const owed = new Map<Step, OwedMarkerState>();
        if (dead) owed.set(key, { state: "dead", attempts: previous });
        const state: RunState = {
          captured: { session_key: runId, payload: capturedPayload(runId), writer: true },
          owed,
          verdict: hasVerdict
            ? { ...OBSERVED_APPENDED, run_id: runId, verdict: "appended", decided_at: at }
            : null,
          otelPending: new Set(["append"]),
        };
        const outcome: CellEvent =
          key === "append"
            ? {
                type: "step_succeeded",
                step: key,
                run_id: runId,
                at,
                observation: OBSERVED_APPENDED,
              }
            : { type: "step_succeeded", step: key, run_id: runId, at };
        const before = structuredClone(state);
        const noChanges = { facts: [], owed: [] };
        expect(decide(state, outcome)).toEqual(noChanges);
        expect(state).toEqual(before);
        expect(
          decide(state, { type: "step_failed", step: key, run_id: runId, at, failure }),
        ).toEqual(noChanges);
        expect(state).toEqual(before);
      }),
      runs,
    );
  });

  test("a duplicate writer capture never queues already accepted work", () => {
    fc.assert(
      fc.property(fc.uuid(), now, fc.boolean(), (runId, at, writer) => {
        const payload = capturedPayload(runId);
        const state: RunState = {
          captured: { session_key: runId, payload, writer: true },
          owed: new Map(),
          verdict: null,
          otelPending: new Set(),
        };
        expect(decide(state, { type: "captured", payload, at, writer }).owed).toEqual([]);
      }),
      runs,
    );
  });

  test("scheduled work is never due before the event", () => {
    fc.assert(
      fc.property(retryableFailureInputs, ([key, previous, at]) => {
        const { state, event } = owedFailure(key, previous, at);
        const { run_id } = event;
        const decisions = [
          decide(state, event),
          decide(state, { type: "replayed", run_id, at }),
          decide(
            { ...state, owed: new Map(), captured: null },
            {
              type: "captured",
              payload: capturedPayload(run_id),
              at,
            },
          ),
        ];
        for (const { owed } of decisions) {
          expect(owed.length).toBeGreaterThan(0);
          for (const change of owed) {
            if (!("next_at" in change)) throw new Error(`Expected scheduling, got ${change.kind}`);
            expect(change.next_at).toBeGreaterThanOrEqual(at);
          }
        }
      }),
      runs,
    );
  });

  test("below the cap, a transient failure consumes exactly one attempt and uses its delay", () => {
    fc.assert(
      fc.property(retryableFailureInputs, ([key, previous, at]) => {
        const { state, event } = owedFailure(key, previous, at);
        expect(decide(state, event)).toEqual({
          facts: [],
          owed: [
            {
              kind: "retry",
              run_id: event.run_id,
              step: event.step,
              attempts: previous + 1,
              next_at: event.at + backoffMs(previous + 1),
              reason: event.failure.reason,
            },
          ],
        });
      }),
      runs,
    );
  });

  test("at or above the cap, a transient failure marks the same step dead without scheduling", () => {
    const overCap = fc.integer({ min: MAX_ATTEMPTS, max: Number.MAX_SAFE_INTEGER - 2 });
    fc.assert(
      fc.property(stepArb, overCap, now, fc.uuid(), (step, over, at, runId) => {
        for (const previous of [MAX_ATTEMPTS - 1, over]) {
          const { state, event } = owedFailure(step, previous, at, runId);
          // The dead owed change retains the row and is the existing alert's input.
          expect(decide(state, event)).toEqual({
            facts: [],
            owed: [
              {
                kind: "dead",
                run_id: runId,
                step,
                attempts: previous + 1,
                reason: `transient failure exhausted after ${previous + 1} attempts: ${event.failure.reason}`,
                replay: `capture-cell replay ${runId}`,
                at,
              },
            ],
          });
        }
      }),
      runs,
    );
  });
});
