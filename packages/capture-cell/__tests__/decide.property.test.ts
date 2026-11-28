import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { backoffMs, decide, MAX_BACKOFF_MS } from "../src/decide";
import { STEPS, type CellEvent, type OwedMarkerState, type RunState, type Step } from "../src/types";
import { capturedPayload, OBSERVED_APPENDED, SOURCE } from "./fixtures";

const attempts = fc.oneof(fc.nat(16), fc.nat(Number.MAX_SAFE_INTEGER - 2));
const now = fc.nat(Number.MAX_SAFE_INTEGER - MAX_BACKOFF_MS);
const step = fc.constantFrom(...STEPS);
const failure = fc.record({
  class: fc.constantFrom("transient" as const, "deterministic" as const),
  reason: fc.string(),
});

const inputs = fc
  .record({
    runId: fc.uuid(),
    sourceIdentity: fc.option(fc.constant(SOURCE), { nil: undefined }),
    at: now,
    writer: fc.option(fc.boolean(), { nil: undefined }),
    alreadyCaptured: fc.boolean(),
    hasVerdict: fc.boolean(),
    markers: fc.uniqueArray(
      fc.tuple(
        step,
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
  .chain((sample) => {
    const { runId, at } = sample;
    const payload = capturedPayload(runId, { source_identity: sample.sourceIdentity });
    const observation = { ...OBSERVED_APPENDED, ...sample.observation };
    const state: RunState = {
      captured: sample.alreadyCaptured
        ? { payload, session_key: payload.source_identity ?? runId, writer: sample.writer }
        : null,
      owed: new Map(sample.markers),
      verdict: sample.hasVerdict
        ? { ...observation, run_id: runId, verdict: observation.observed, decided_at: at }
        : null,
      otelPending: new Set(sample.pending),
    };
    return fc
      .oneof(
        fc.boolean().map((writer): CellEvent => ({ type: "captured", payload, at, writer })),
        fc.constantFrom("cell" as const, "shadow" as const).map((mode): CellEvent => ({
          type: "step_succeeded",
          step: "append",
          run_id: runId,
          observation,
          at,
          mode,
        })),
        fc.constant<CellEvent>({ type: "step_succeeded", step: "otel", run_id: runId, at }),
        fc.tuple(step, failure).map(([step, failure]): CellEvent => ({
          type: "step_failed",
          step,
          run_id: runId,
          failure,
          at,
        })),
        fc.constant<CellEvent>({ type: "replayed", run_id: runId, at }),
      )
      .map((event) => ({ state, event }));
  });

const runs = { numRuns: 250 };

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
      fc.property(attempts.map((previous) => previous + 1), (attempt) => {
        const delay = backoffMs(attempt);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(MAX_BACKOFF_MS);
      }),
      runs,
    );
  });
});

describe("capture-cell decide properties", () => {
  test("returns the same decision for equal inputs without throwing or mutating them", () => {
    fc.assert(
      fc.property(inputs, ({ state, event }) => {
        const before = structuredClone({ state, event });
        const first = decide(state, event);
        expect(Array.isArray(first.facts)).toBe(true);
        expect(Array.isArray(first.owed)).toBe(true);
        expect({ state, event }).toEqual(before);
        const equal = structuredClone(before);
        expect(decide(equal.state, equal.event)).toEqual(first);
        expect(equal).toEqual(before);
      }),
      runs,
    );
  });

  test("late step outcomes never reschedule a dead or settled marker", () => {
    fc.assert(
      fc.property(step, fc.boolean(), attempts, now, failure, (key, dead, previous, at, failure) => {
        // The store represents a settled step by deleting its marker. An explicit
        // replay (or a shadow-to-writer adoption) can legitimately revive it.
        const runId = "run";
        const owed = new Map<Step, OwedMarkerState>();
        if (dead) owed.set(key, { state: "dead", attempts: previous });
        const state: RunState = {
          captured: { session_key: runId, payload: capturedPayload(runId), writer: true },
          owed,
          verdict: null,
          otelPending: new Set(),
        };
        const outcome: CellEvent =
          key === "append"
            ? { type: "step_succeeded", step: key, run_id: runId, at, observation: OBSERVED_APPENDED }
            : { type: "step_succeeded", step: key, run_id: runId, at };
        expect(decide(state, outcome).owed).toEqual([]);
        expect(
          decide(state, { type: "step_failed", step: key, run_id: runId, at, failure }).owed,
        ).toEqual([]);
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
      fc.property(inputs, ({ state, event }) => {
        for (const change of decide(state, event).owed) {
          if ("next_at" in change) expect(change.next_at).toBeGreaterThanOrEqual(event.at);
        }
      }),
      runs,
    );
  });

  test("a transient failure consumes exactly one attempt and uses its delay", () => {
    fc.assert(
      fc.property(step, attempts, now, (key, previous, at) => {
        const runId = "run";
        const state: RunState = {
          captured: { session_key: runId, payload: capturedPayload(runId) },
          owed: new Map([[key, { state: "owed", attempts: previous }]]),
          verdict: null,
          otelPending: new Set(),
        };
        const result = decide(state, {
          type: "step_failed",
          run_id: runId,
          step: key,
          failure: { class: "transient", reason: "busy" },
          at,
        });
        expect(result.owed).toEqual([
          {
            kind: "retry",
            run_id: runId,
            step: key,
            attempts: previous + 1,
            next_at: at + backoffMs(previous + 1),
            reason: "busy",
          },
        ]);
      }),
      runs,
    );
  });
});
