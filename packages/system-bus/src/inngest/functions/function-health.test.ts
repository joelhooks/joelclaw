import { describe, expect, mock, test } from "bun:test";
import { type IncidentLatchStore, makeIncidentLatch } from "@joelclaw/incident-latch";
import { Effect } from "effect";
import {
  __functionHealthTestUtils,
  cronCadenceMs,
  cronScheduleCadenceMs,
  type FunctionHealthDependencies,
  type LastSuccessfulRun,
  runFunctionHealthCheck,
} from "./function-health";
import type {
  ExpectedFunctionSpec,
  RegisteredFunctionSpec,
} from "./trigger-audit";

const NOW = Date.parse("2026-07-24T18:20:00.000Z");
const SLUG = "system-bus-host-ai-hero-confirmation-reconciler";

function expectedMap(): Map<string, ExpectedFunctionSpec> {
  return new Map([
    [
      SLUG,
      {
        name: "AI Hero confirmation reconciler",
        triggers: ["CRON:17 * * * *"],
      },
    ],
  ]);
}

function registeredMap(): Map<string, RegisteredFunctionSpec> {
  return new Map([
    [
      SLUG,
      {
        id: "runtime-function-id",
        slug: SLUG,
        name: "AI Hero confirmation reconciler",
        triggers: [{ type: "CRON", value: "17 * * * *" }],
      },
    ],
  ]);
}

function dependencies(
  overrides: Partial<FunctionHealthDependencies> = {},
): FunctionHealthDependencies {
  return {
    expected: async () => expectedMap(),
    registered: async () => registeredMap(),
    register: async () => undefined,
    readLastSuccessfulRun: async () => ({
      id: "healthy-run",
      startedAt: "2026-07-24T17:17:00.000Z",
    }),
    checkDeadCron: async () => ({ speak: true, kind: "first" }),
    resolveDeadCron: async () => false,
    sendDigest: async () => ({ accepted: true }),
    report: async () => undefined,
    sleep: async () => undefined,
    now: () => NOW,
    monitorStartedAt: NOW - 24 * 60 * 60_000,
    registrationAttemptCap: 3,
    registrationBackoffMs: 1,
    ...overrides,
  };
}

function memoryLatchStore(): IncidentLatchStore {
  const state = new Map<
    string,
    { attempt: number; firstSeenAt: number; finalNoticeSent: boolean }
  >();
  return {
    check: (key, input) => Effect.sync(() => {
      const current = state.get(key);
      if (!current) {
        state.set(key, {
          attempt: 1,
          firstSeenAt: input.now,
          finalNoticeSent: false,
        });
        return { kind: "first" as const, attempt: 1, firstSeenAt: input.now };
      }
      const attempt = Math.min(current.attempt + 1, input.attemptCap);
      const finalNotice = attempt >= input.attemptCap && !current.finalNoticeSent;
      state.set(key, {
        ...current,
        attempt,
        finalNoticeSent: current.finalNoticeSent || finalNotice,
      });
      return {
        kind: finalNotice ? "final-notice" as const : "repeat-silenced" as const,
        attempt,
        firstSeenAt: current.firstSeenAt,
      };
    }),
    resolve: (key) => Effect.sync(() => state.delete(key)),
  };
}

describe("function registration and cron run health", () => {
  test("skips the retired stale sweep without relaxing registration repair", async () => {
    const retired = "system-bus-host-conversation-thread-stale-sweep";
    const expected = expectedMap();
    expected.set(retired, { name: "Retired stale sweep", triggers: ["CRON:0 * * * *"] });
    const registered = registeredMap();
    for (const slug of [
      "system-bus-host-gateway/behavior.daily-review",
      "system-bus-host-telegram-noise-rate-guard",
    ]) {
      expected.set(slug, { name: slug, triggers: ["CRON:0 * * * *"] });
      registered.set(slug, { ...registeredMap().get(SLUG)!, slug });
    }
    let registrationAttempts = 0;
    const checked: string[] = [];
    const result = await runFunctionHealthCheck(
      dependencies({
        expected: async () => expected,
        registered: async () => registered,
        register: async () => {
          registrationAttempts += 1;
          registered.set(retired, { ...registeredMap().get(SLUG)!, slug: retired });
        },
        readLastSuccessfulRun: async ({ slug }) => {
          checked.push(slug);
          return null;
        },
      }),
    );
    expect(registrationAttempts).toBe(1);
    expect(result.registration.missingBefore).toEqual([retired]);
    expect(result.registration.missingAfter).toEqual([]);
    expect(checked).toEqual([SLUG]);
    expect(result.cron.checked).toBe(1);
  });

  test("checks every cron and sends a single digest with dead and recovered rows", async () => {
    const expected = expectedMap();
    const registered = registeredMap();
    const staleTwo = "system-bus-host-system/agent-usage.scan";
    const recovered = "system-bus-host-recovered";
    const unreadable = "system-bus-host-unreadable";
    for (const slug of [unreadable, staleTwo, recovered]) {
      expected.set(slug, expectedMap().get(SLUG)!);
      registered.set(slug, { ...registeredMap().get(SLUG)!, slug });
    }
    const checked: string[] = [];
    const bodies: string[] = [];
    const reports: string[] = [];
    const readLastSuccessfulRun = async ({ slug }: RegisteredFunctionSpec) => {
      checked.push(slug);
      if (slug === unreadable) throw new Error("GraphQL unavailable for fixture");
      return slug === recovered ? { id: "healthy", startedAt: new Date(NOW).toISOString() } : null;
    };
    await expect(
      runFunctionHealthCheck(
        dependencies({
          expected: async () => expected,
          registered: async () => registered,
          readLastSuccessfulRun,
          resolveDeadCron: async (slug) => slug === recovered,
          sendDigest: async (digest) => {
            bodies.push(__functionHealthTestUtils.cronDigestMessage(digest));
            throw new Error("Rat King refused the send");
          },
          report: async (outcome) => {
            reports.push(outcome.digest, ...outcome.failures);
          },
        }),
      ),
    ).rejects.toThrow("2 failure(s)");

    expect(checked).toEqual([SLUG, unreadable, staleTwo, recovered]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(SLUG);
    expect(bodies[0]).toContain(staleTwo);
    expect(bodies[0]).toContain(`Recovered crons (1):\n- ${recovered}`);
    expect(reports).toEqual([
      "failed",
      `${unreadable}: Error: GraphQL unavailable for fixture`,
      "cron digest: Error: Rat King refused the send",
    ]);
  });

  test("re-registers a missing function and proves it appeared", async () => {
    let registered = new Map<string, RegisteredFunctionSpec>();
    let registrationPuts = 0;

    const result = await runFunctionHealthCheck(dependencies({
      registered: async () => registered,
      register: async () => {
        registrationPuts += 1;
        registered = registeredMap();
      },
    }));

    expect(registrationPuts).toBe(1);
    expect(result.registration).toMatchObject({
      missingBefore: [SLUG],
      missingAfter: [],
      attempts: 1,
      repaired: true,
    });
  });

  test("retries a failed registration PUT with exponential backoff", async () => {
    let registered = new Map<string, RegisteredFunctionSpec>();
    let registrationPuts = 0;
    const sleeps: number[] = [];

    const result = await runFunctionHealthCheck(dependencies({
      registered: async () => registered,
      register: async () => {
        registrationPuts += 1;
        if (registrationPuts === 1) throw new Error("test endpoint unavailable");
        registered = registeredMap();
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      registrationBackoffMs: 25,
    }));

    expect(registrationPuts).toBe(2);
    expect(sleeps).toEqual([25]);
    expect(result.registration).toMatchObject({
      missingAfter: [],
      attempts: 2,
      repaired: true,
      errors: ["Error: test endpoint unavailable"],
    });
  });

  test("uses the cron offset to derive the real hourly cadence", () => {
    expect(cronCadenceMs("17 * * * *", NOW)).toBe(60 * 60_000);
    expect(cronCadenceMs("TZ=America/Los_Angeles 17 * * * *", NOW)).toBe(
      60 * 60_000,
    );
    expect(cronCadenceMs("0 17,22 * * *", NOW)).toBe(19 * 60 * 60_000);
    expect(
      cronScheduleCadenceMs([
        "0 17 * * 1-5",
        "0 2 * * 2-6",
        "0 22 * * 1-5",
        "30 13 * * 1-5",
      ], NOW),
    ).toBe(59.5 * 60 * 60_000);
  });

  test("a paused cron produces one alert and silences the repeat", async () => {
    const latch = makeIncidentLatch(memoryLatchStore(), { now: () => NOW });
    let notifications = 0;
    const readLastSuccessfulRun = async (): Promise<LastSuccessfulRun | null> => ({
      id: "stale-run",
      startedAt: "2026-07-24T15:17:00.000Z",
    });
    const deps = dependencies({
      readLastSuccessfulRun,
      checkDeadCron: () =>
        Effect.runPromise(
          latch.check(SLUG, {
            quietWindowMs: 24 * 60 * 60_000,
            attemptCap: 3,
          }),
        ),
      sendDigest: async () => {
        notifications += 1;
        return { accepted: true };
      },
    });

    const first = await runFunctionHealthCheck(deps);
    const second = await runFunctionHealthCheck(deps);

    expect(first.cron.stale).toHaveLength(1);
    expect(first.cron.stale[0]).toMatchObject({
      slug: SLUG,
      cron: "17 * * * *",
      lastSuccessfulRun: { startedAt: "2026-07-24T15:17:00.000Z" },
      stale: true,
    });
    expect(second.cron.stale).toHaveLength(1);
    expect(notifications).toBe(1);
  });

  test("refused digests leave the incident open and stop at the cap", async () => {
    const latch = makeIncidentLatch(memoryLatchStore(), { now: () => NOW });
    const sendDigest = mock(async () => {
      throw new Error("refused");
    });
    const resolveDeadCron = mock(async () => true);
    const deps = dependencies({
      readLastSuccessfulRun: async () => null,
      checkDeadCron: () =>
        Effect.runPromise(
          latch.check(SLUG, {
            quietWindowMs: 24 * 60 * 60_000,
            attemptCap: 3,
          }),
        ),
      sendDigest,
      resolveDeadCron,
    });
    await expect(runFunctionHealthCheck(deps)).rejects.toThrow("refused");
    await expect(runFunctionHealthCheck(deps)).resolves.toBeDefined();
    await expect(runFunctionHealthCheck(deps)).rejects.toThrow("refused");
    await expect(runFunctionHealthCheck(deps)).resolves.toBeDefined();
    expect(sendDigest).toHaveBeenCalledTimes(2);
    expect(resolveDeadCron).not.toHaveBeenCalled();
  });

  test("does not alert a never-run cron before two cadences elapse", async () => {
    let notifications = 0;
    const result = await runFunctionHealthCheck(
      dependencies({
        readLastSuccessfulRun: async () => null,
        monitorStartedAt: NOW - 90 * 60_000,
        sendDigest: async () => {
          notifications += 1;
          return { accepted: true };
        },
      }),
    );

    expect(result.cron.stale).toEqual([]);
    expect(notifications).toBe(0);
  });

  test("resolves the incident latch after a successful run", async () => {
    const resolved: string[] = [];
    const result = await runFunctionHealthCheck(
      dependencies({
        resolveDeadCron: async (slug) => {
          resolved.push(slug);
          return true;
        },
      }),
    );

    expect(result.cron.stale).toEqual([]);
    expect(resolved).toEqual([SLUG]);
  });
});
