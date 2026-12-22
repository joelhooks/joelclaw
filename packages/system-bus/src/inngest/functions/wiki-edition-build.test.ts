import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { StepError } from "inngest";
import * as notification from "../../lib/notify-agent";
import * as joel from "../../lib/notify-joel";
import * as telemetry from "../../observability/emit";
import { __wikiEditionBuildTestUtils, wikiEditionBuild } from "./wiki-edition-build";

const {
  WIKI_BUILD_DESK,
  blockedSourceRuns,
  buildNotification,
  parseEditionBuild,
  buildEditionFailure,
  buildStaticFailure,
  runBuildEdition,
  runBuildStatic,
  setExecFileForTest,
  limits,
} = __wikiEditionBuildTestUtils;
afterEach(() => mock.restore());

/** An execFile rejection shaped like Node/Bun's: message, code/signal/killed, streams. */
function execRejection(fields: {
  command?: string;
  code?: number | string | null;
  signal?: string | null;
  killed?: boolean;
  stdout?: string;
  stderr?: string;
}) {
  const { command = "bun run build", ...rest } = fields;
  return Object.assign(new Error(`Command failed: ${command}`), {
    code: null,
    signal: null,
    killed: false,
    stdout: "",
    stderr: "",
    ...rest,
  });
}

function rejectingExec(error: Error) {
  const calls: Array<{ file: string; args: string[]; cwd: string; timeout: number }> = [];
  const exec = async (file: string, args: string[], options: { cwd: string; timeout: number }) => {
    calls.push({ file, args, cwd: options.cwd, timeout: options.timeout });
    throw error;
  };
  return { exec, calls };
}

/** A clock that reads 0 at the start and `elapsedMs` when the rejection lands. */
function clockAfter(elapsedMs: number) {
  let calls = 0;
  return () => (calls++ === 0 ? 0 : elapsedMs);
}

function errorOf(result: Awaited<ReturnType<typeof runBuildEdition>>): string {
  if (result.ok) throw new Error("expected failure");
  return result.error;
}

// Built at runtime so no secret-shaped literal sits in source.
const FAKE_GITHUB_TOKEN = `ghp_${"Zq9".repeat(12)}`;
const FAKE_BEARER = `Bearer ${"k7Lm".repeat(8)}`;

describe("wiki edition build keeps the real error from a rejected execFile", () => {
  test("build-edition: CLI failure JSON on stdout gives that error, state and exit code", async () => {
    const { exec, calls } = rejectingExec(
      execRejection({
        command: "bun run src/cli/wiki.ts edition build --gmail --json",
        code: 1,
        stdout: JSON.stringify({
          state: "failed",
          error: "gmail source timed out after 3 attempts",
          sourceRuns: [{ kind: "gmail", status: "failed" }],
        }),
        stderr: "some noisy warning",
      }),
    );
    const result = await runBuildEdition(exec);
    expect(calls).toEqual([
      {
        file: "bun",
        args: ["run", "src/cli/wiki.ts", "edition", "build", "--gmail", "--json"],
        cwd: limits.WIKI_CWD,
        timeout: limits.COMMAND_TIMEOUT_MS,
      },
    ]);
    expect(result).toEqual({
      ok: false,
      phase: "build-edition",
      state: "failed",
      error: "exit 1: failed: gmail source timed out after 3 attempts",
    });
    // No sourceRuns or kinds are copied into a failed result.
    expect(result).not.toHaveProperty("sourceRuns");
    expect(errorOf(result)).not.toContain("Command failed");
  });

  test("build-edition: CLI JSON with an empty error falls back to the stderr tail", async () => {
    const { exec } = rejectingExec(
      execRejection({
        code: 1,
        stdout: JSON.stringify({ state: "failed", error: "" }),
        stderr: "TypeError: cannot read properties of undefined (reading 'loops')",
      }),
    );
    expect(errorOf(await runBuildEdition(exec))).toBe(
      "exit 1: failed: TypeError: cannot read properties of undefined (reading 'loops')",
    );
  });

  test("build-edition: only allowlisted JSON fields are read; extra private strings never leak", async () => {
    const { exec } = rejectingExec(
      execRejection({
        code: 1,
        stdout: JSON.stringify({
          state: "failed",
          error: "   ",
          phase: "gmail-fetch",
          editionId: "2026-12-12",
          message: "private-top-level-string",
          detail: { observations: "private-nested-content" },
          sourceRuns: [{ kind: "gmail", status: "failed", observations: "private-run-content" }],
        }),
      }),
    );
    const error = errorOf(await runBuildEdition(exec));
    expect(error).toBe("exit 1: failed (phase gmail-fetch, edition 2026-12-12): no error text");
    for (const secret of [
      "private-top-level-string",
      "private-nested-content",
      "private-run-content",
    ])
      expect(error).not.toContain(secret);
  });

  test("build-edition: any stdout that is not exactly one JSON object is ignored; stderr only", () => {
    const json = JSON.stringify({
      state: "failed",
      error: "private-error-in-mixed-stdout",
      message: "private-top-level-string",
      sourceRuns: [{ kind: "private-kind", status: "failed", observations: "private-run" }],
    });
    const preamble = "[wiki] loading private-preamble-source\n";
    const mixed = {
      preamble: `${preamble}${json}\n`,
      prettyAfterPreamble: `${preamble}${JSON.stringify(JSON.parse(json), null, 2)}`,
      arrayAfterPreamble: `${preamble}[${json}]`,
      logPrefixedObject: `info: ${json}`,
      laterProgressObject: `${json}\n{"progress":1}`,
      truncated: json.slice(0, -10),
      array: `[${json}]`,
      plainLog: "[graph] linking private-plain-log\n",
    };
    for (const [name, stdout] of Object.entries(mixed)) {
      const withStderr = errorOf(
        buildEditionFailure(execRejection({ code: 1, stdout, stderr: "wiki CLI crashed" })),
      );
      const withoutStderr = errorOf(buildEditionFailure(execRejection({ code: 1, stdout })));
      expect({ name, text: withStderr }).toEqual({ name, text: "exit 1: wiki CLI crashed" });
      expect({ name, text: withoutStderr }).toEqual({ name, text: "exit 1: no error text" });
      for (const text of [withStderr, withoutStderr]) expect(text).not.toContain("private");
    }
  });

  test("build-edition: state, phase and editionId are capped at 80 so the error survives", () => {
    const result = buildEditionFailure(
      execRejection({
        code: 1,
        stdout: JSON.stringify({
          state: `failed${"s".repeat(5_000)}`,
          phase: "p".repeat(5_000),
          editionId: "e".repeat(5_000),
          error: "the real short error",
        }),
      }),
    );
    if (result.ok) throw new Error("expected failure");
    const cap = limits.FIELD_MAX_CHARS;
    expect(result.state).toHaveLength(cap);
    expect(result.error).toBe(
      `exit 1: failed${"s".repeat(cap - 6)} (phase ${"p".repeat(cap)}, edition ${"e".repeat(cap)}): the real short error`,
    );
  });

  test("build-edition: JSON without a state, or JSON-looking stdout, never falls back to its raw tail", () => {
    const noState = JSON.stringify({ message: "private-top-level-string", ok: false });
    expect(errorOf(buildEditionFailure(execRejection({ code: 1, stdout: noState })))).toBe(
      "exit 1: no error text",
    );
    expect(
      errorOf(
        buildEditionFailure(
          execRejection({ code: 1, stdout: noState, stderr: "bun: wiki CLI crashed" }),
        ),
      ),
    ).toBe("exit 1: bun: wiki CLI crashed");
    const truncated = '{"state":"failed","message":"private-top-level-string"';
    const malformed = errorOf(buildEditionFailure(execRejection({ code: 1, stdout: truncated })));
    expect(malformed).toBe("exit 1: no error text");
    expect(
      errorOf(buildEditionFailure(execRejection({ code: 1, stdout: '["private-array"]' }))),
    ).toBe("exit 1: no error text");
  });

  test("build-edition: exit-0 failed JSON also falls back to stderr", async () => {
    const exec = async () => ({
      stdout: JSON.stringify({ state: "cancelled", error: null }),
      stderr: "cancelled by operator",
    });
    expect(errorOf(await runBuildEdition(exec))).toBe("cancelled: cancelled by operator");
  });

  test("build-edition: stderr-only failure gives the stderr tail and exit code", async () => {
    const { exec } = rejectingExec(
      execRejection({
        code: 2,
        stderr: `${"warming caches\n".repeat(5)}error: Cannot find module 'zod' from ./src/cli/wiki.ts\n`,
      }),
    );
    const error = errorOf(await runBuildEdition(exec));
    expect(error).toStartWith("exit 2: warming caches\n");
    // Paths keep their basename; bare dotted names read as hosts to the redactor.
    expect(error).toEndWith("error: Cannot find module 'zod' from wiki.ts");
    expect(error).not.toContain("Command failed");
  });

  test("build-edition: non-JSON stdout with empty stderr gives no error text", async () => {
    const { exec } = rejectingExec(
      execRejection({ code: 1, stdout: "starting\nboom: lockfile held by another build\n" }),
    );
    expect(errorOf(await runBuildEdition(exec))).toBe("exit 1: no error text");
  });

  test("build-edition: the exists path on a rejected exit is unchanged", async () => {
    const { exec } = rejectingExec(
      execRejection({
        code: 1,
        stdout: JSON.stringify({ state: "exists", editionId: "2026-12-12" }),
        stderr: "edition already exists",
      }),
    );
    expect(await runBuildEdition(exec)).toMatchObject({
      ok: true,
      state: "exists",
      editionId: "2026-12-12",
    });
  });

  test("timeouts say timeout and the limit for both phases", async () => {
    const timedOut = execRejection({
      killed: true,
      signal: "SIGTERM",
      stdout: "[graph] linking",
      stderr: "still fetching gmail",
    });
    // Boundary: elapsed exactly at the limit is a timeout; one millisecond short is a signal.
    const edition = errorOf(
      await runBuildEdition(rejectingExec(timedOut).exec, clockAfter(limits.COMMAND_TIMEOUT_MS)),
    );
    expect(edition).toBe("timeout after 1320s (1320000ms, SIGTERM): still fetching gmail");
    const editionShort = errorOf(
      await runBuildEdition(
        rejectingExec(timedOut).exec,
        clockAfter(limits.COMMAND_TIMEOUT_MS - 1),
      ),
    );
    expect(editionShort).toBe("signal SIGTERM: still fetching gmail");

    const built = parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" }));
    const { exec, calls } = rejectingExec(timedOut);
    const staticResult = await runBuildStatic(
      built,
      exec,
      clockAfter(limits.SITE_BUILD_TIMEOUT_MS),
    );
    const staticShort = await runBuildStatic(
      built,
      rejectingExec(timedOut).exec,
      clockAfter(limits.SITE_BUILD_TIMEOUT_MS - 1),
    );
    expect(errorOf(staticShort)).toStartWith("signal SIGTERM: stderr:\nstill fetching gmail");
    expect(calls).toEqual([
      {
        file: "bun",
        args: ["run", "build"],
        cwd: limits.WIKI_CWD,
        timeout: limits.SITE_BUILD_TIMEOUT_MS,
      },
    ]);
    // build-static is unchanged: both stream tails stay.
    expect(errorOf(staticResult)).toBe(
      "timeout after 1800s (1800000ms, SIGTERM): stderr:\nstill fetching gmail\nstdout:\n[graph] linking",
    );
  });

  test("a killing signal without a timeout and a maxBuffer overflow are named", async () => {
    expect(errorOf(buildStaticFailure(execRejection({ signal: "SIGKILL", stderr: "oom" })))).toBe(
      "signal SIGKILL: stderr:\noom",
    );
    // killed: true only means Node sent the signal; 12s into a 600s limit is not a timeout.
    const killedEarly = execRejection({ killed: true, signal: "SIGTERM", stderr: "stopping" });
    expect(
      errorOf(await runBuildEdition(rejectingExec(killedEarly).exec, clockAfter(12_000))),
    ).toBe("signal SIGTERM: stopping");
    expect(
      errorOf(
        await runBuildStatic(
          parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" })),
          rejectingExec(killedEarly).exec,
          clockAfter(12_000),
        ),
      ),
    ).toBe("signal SIGTERM: stderr:\nstopping");
    // With no elapsed time known, killed: true is still reported as a signal kill.
    expect(errorOf(buildEditionFailure(killedEarly))).toBe("signal SIGTERM: stopping");
    expect(
      errorOf(
        buildStaticFailure(
          execRejection({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", stdout: "page 9001" }),
        ),
      ),
    ).toBe("error ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout:\npage 9001");
  });

  test("build-static: keeps both stream tails, where the failing stage prints", async () => {
    const built = parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" }));
    const { exec } = rejectingExec(
      execRejection({
        code: 1,
        stdout: "[vite] built in 41s\n[search-index] writing\n",
        stderr: "search-index: duplicate id brain/projects/foo\n",
      }),
    );
    expect(errorOf(await runBuildStatic(built, exec))).toBe(
      "exit 1: stderr:\nsearch-index: duplicate id brain/projects/foo\nstdout:\n[vite] built in 41s\n[search-index] writing",
    );
  });

  test("redaction strips tokens, bearer values and home paths before storing", async () => {
    const leaky = [
      `fetch failed with ${FAKE_BEARER}`,
      `GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`,
      "at /home/joel/Code/joelhooks/joelclaw-wiki/src/cli/wiki.ts:42",
    ].join("\n");
    const edition = errorOf(
      await runBuildEdition(rejectingExec(execRejection({ code: 1, stderr: leaky })).exec),
    );
    const fromJson = errorOf(
      buildEditionFailure(
        execRejection({
          code: 1,
          stdout: JSON.stringify({ state: "failed", error: `auth ${FAKE_BEARER} rejected` }),
        }),
      ),
    );
    const staticError = errorOf(buildStaticFailure(execRejection({ code: 1, stdout: leaky })));
    for (const text of [edition, fromJson, staticError]) {
      expect(text).not.toContain(FAKE_GITHUB_TOKEN);
      expect(text).not.toContain(FAKE_BEARER.slice(7));
      expect(text).not.toContain("/home/joel");
    }
    expect(edition).toContain("[REDACTED]");
    expect(edition).toContain("wiki.ts:42");
  });

  test("the whole composed error is redacted: tokens in state, code and signal", () => {
    const inState = buildEditionFailure(
      execRejection({
        code: 1,
        stdout: JSON.stringify({ state: `failed ${FAKE_GITHUB_TOKEN}`, error: "boom" }),
      }),
    );
    if (inState.ok) throw new Error("expected failure");
    expect(inState.error).toStartWith("exit 1: failed [REDACTED]: boom");
    // state also reaches OTEL metadata, so it is redacted too.
    expect(inState.state).toBe("failed [REDACTED]");

    const inCode = errorOf(
      buildStaticFailure(execRejection({ code: FAKE_GITHUB_TOKEN, stderr: "spawn failed" })),
    );
    expect(inCode).toBe("error [REDACTED]: stderr:\nspawn failed");

    const inSignal = errorOf(
      buildEditionFailure(execRejection({ signal: FAKE_BEARER, stderr: "killed" })),
    );
    expect(inSignal).toBe("signal Bearer [REDACTED]: killed");
    for (const text of [inState.error, inCode, inSignal]) {
      expect(text).not.toContain(FAKE_GITHUB_TOKEN);
      expect(text).not.toContain(FAKE_BEARER.slice(7));
    }
  });

  test("a home path sitting right at the tail cut is redacted before slicing", () => {
    const path = "/home/joel/Code/client-project/src/file.ts";
    // A raw last-1,500 cut would land inside the path, leaving "ient-project/src/file.ts".
    const stderr = `${path} ${"y".repeat(1_475)}`;
    expect(stderr.slice(-1_500)).toStartWith("ient-project/src/file.ts ");
    for (const text of [
      errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
      errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
    ]) {
      expect(text).not.toContain("project");
      expect(text).not.toContain("/home");
      expect(text).toEndWith("y".repeat(40));
    }
  });

  test("a single 1,500-character stderr line keeps its last characters", () => {
    const line = `${"q".repeat(1_500 - "FAILED-AT-THE-END".length)}FAILED-AT-THE-END`;
    expect(line).toHaveLength(1_500);
    const edition = errorOf(buildEditionFailure(execRejection({ code: 1, stderr: line })));
    expect(edition).toBe(`exit 1: ${line}`);
    const staticError = errorOf(buildStaticFailure(execRejection({ code: 1, stderr: line })));
    expect(staticError).toEndWith("FAILED-AT-THE-END");
    // A 3,000-character line with a path past the old 1,500 cap: redacted, end kept.
    const long = `${"w ".repeat(1_000)}at /home/joel/private/x.ts ${"v".repeat(900)}END`;
    const longError = errorOf(buildEditionFailure(execRejection({ code: 1, stderr: long })));
    expect(longError).toEndWith("END");
    expect(longError).not.toContain("/home");
  });

  test("a secret cut by the tail boundary is still redacted", () => {
    const stderr = `token=${FAKE_GITHUB_TOKEN} ${"y".repeat(1_480)}`;
    const error = errorOf(buildEditionFailure(execRejection({ code: 1, stderr })));
    expect(error).not.toContain(FAKE_GITHUB_TOKEN.slice(-12));
  });

  test("each phase error is capped at 2,000 characters and keeps the end", async () => {
    const huge = (label: string) =>
      `${label}-start\n${"line of build noise\n".repeat(2_000)}${label}-end`;
    const built = parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" }));
    const staticError = errorOf(
      await runBuildStatic(
        built,
        rejectingExec(execRejection({ code: 1, stdout: huge("out"), stderr: huge("err") })).exec,
      ),
    );
    expect(staticError.length).toBeLessThanOrEqual(limits.PHASE_ERROR_MAX_CHARS);
    expect(staticError).toContain("err-end");
    expect(staticError).toEndWith("out-end");
    expect(staticError).not.toContain("out-start");

    const editionError = errorOf(
      await runBuildEdition(rejectingExec(execRejection({ code: 1, stderr: huge("err") })).exec),
    );
    expect(editionError.length).toBeLessThanOrEqual(limits.PHASE_ERROR_MAX_CHARS);
    expect(editionError).toEndWith("err-end");

    const jsonError = errorOf(
      buildEditionFailure(
        execRejection({
          code: 1,
          stdout: JSON.stringify({ state: "failed", error: "z".repeat(5_000) }),
        }),
      ),
    );
    expect(jsonError.length).toBeLessThanOrEqual(limits.PHASE_ERROR_MAX_CHARS);
    // The detail leads, so the cap can never cut it.
    expect(jsonError).toStartWith("exit 1: failed: zzz");

    const timedOutJson = errorOf(
      await runBuildEdition(
        rejectingExec(
          execRejection({
            killed: true,
            signal: "SIGTERM",
            stdout: JSON.stringify({ state: "failed", error: "z".repeat(5_000) }),
          }),
        ).exec,
        clockAfter(limits.COMMAND_TIMEOUT_MS),
      ),
    );
    expect(timedOutJson.length).toBeLessThanOrEqual(limits.PHASE_ERROR_MAX_CHARS);
    expect(timedOutJson).toStartWith("timeout after 1320s (1320000ms, SIGTERM): failed: zzz");
  });
});

describe("wiki edition build follow-ups to the error review", () => {
  test("build-edition: exit 0 with stdout that is not one JSON object fails with the stderr tail", async () => {
    const json = JSON.stringify({ state: "built", editionId: "private-edition-id" });
    const stdouts = {
      empty: "",
      plainLog: "[graph] linking private-plain-log\n",
      preamble: `[wiki] loading private-preamble\n${json}`,
      array: `[${json}]`,
      truncated: json.slice(0, -5),
      laterProgressObject: `${json}\n{"progress":1}`,
    };
    for (const [name, stdout] of Object.entries(stdouts)) {
      const withStderr = errorOf(
        await runBuildEdition(async () => ({
          stdout,
          stderr: `auth failed: GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`,
        })),
      );
      const withoutStderr = errorOf(await runBuildEdition(async () => ({ stdout, stderr: "" })));
      expect({ name, text: withStderr }).toEqual({
        name,
        text: "stdout was not one JSON object: auth failed: GITHUB_TOKEN=[REDACTED]",
      });
      expect({ name, text: withoutStderr }).toEqual({
        name,
        text: "stdout was not one JSON object: no error text",
      });
      for (const text of [withStderr, withoutStderr]) expect(text).not.toContain("private");
    }
  });

  test("build-edition: failure paths read only state, error, editionId and phase from the JSON", async () => {
    const allowed = ["state", "error", "editionId", "phase"];
    const cases = [
      { state: "failed", exitCode: 0 },
      { state: "cancelled", exitCode: 0 },
      { state: "failed", exitCode: 1 },
      { state: "cancelled", exitCode: 1 },
    ];
    for (const { state, exitCode } of cases) {
      const reads = new Set<string>();
      const raw = {
        state,
        error: "fixture error",
        sourceRuns: [{ kind: "mail", status: "failed" }],
        written: 3,
      };
      const recorded = new Proxy(raw, {
        get(target, key, receiver) {
          if (typeof key === "string") reads.add(key);
          return Reflect.get(target, key, receiver);
        },
      });
      spyOn(JSON, "parse").mockReturnValueOnce(recorded);
      const stdout = JSON.stringify(raw);
      const exec =
        exitCode === 0
          ? async () => ({ stdout, stderr: "" })
          : rejectingExec(execRejection({ code: exitCode, stdout })).exec;
      const result = await runBuildEdition(exec);
      mock.restore();
      expect(result).toEqual({
        ok: false,
        phase: "build-edition",
        state,
        error: `${exitCode === 0 ? "" : `exit ${exitCode}: `}${state}: fixture error`,
      });
      const unexpected = [...reads].filter((key) => !allowed.includes(key));
      expect({ state, exitCode, unexpected }).toEqual({ state, exitCode, unexpected: [] });
    }
  });

  test("timeout versus signal uses the monotonic clock, not the wall clock", async () => {
    const killed = execRejection({ killed: true, signal: "SIGTERM", stderr: "stopping" });
    const built = parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" }));
    // A wall-clock jump past both limits must not turn a quick signal kill into a timeout.
    let wall = 0;
    spyOn(Date, "now").mockImplementation(() => (wall += limits.SITE_BUILD_TIMEOUT_MS + 1));
    expect(errorOf(await runBuildEdition(rejectingExec(killed).exec))).toBe(
      "signal SIGTERM: stopping",
    );
    expect(errorOf(await runBuildStatic(built, rejectingExec(killed).exec))).toBe(
      "signal SIGTERM: stderr:\nstopping",
    );
    mock.restore();
    // The monotonic clock is the one consulted: past the limit, it is a timeout.
    let monotonic = 0;
    spyOn(performance, "now").mockImplementation(() => (monotonic += limits.SITE_BUILD_TIMEOUT_MS));
    expect(errorOf(await runBuildEdition(rejectingExec(killed).exec))).toBe(
      "timeout after 1320s (1320000ms, SIGTERM): stopping",
    );
    expect(errorOf(await runBuildStatic(built, rejectingExec(killed).exec))).toBe(
      "timeout after 1800s (1800000ms, SIGTERM): stderr:\nstopping",
    );
  });
});

describe("wiki edition build wiring through the handler", () => {
  const handler = (wikiEditionBuild as unknown as { fn: (ctx: unknown) => Promise<unknown> }).fn;
  const EDITION_ARGS = ["run", "src/cli/wiki.ts", "edition", "build", "--gmail", "--json"];

  afterEach(() => setExecFileForTest());

  /** Runs the real step bodies; execFile answers per command from `answers`. */
  async function runHandler(answers: { edition: () => unknown; static?: () => unknown }) {
    const commands: string[][] = [];
    setExecFileForTest(async (_file, args) => {
      commands.push(args);
      const answer = args.includes("edition") ? answers.edition() : answers.static?.();
      if (answer instanceof Error) throw answer;
      return answer as { stdout: string; stderr: string };
    });
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const joelNotice = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    const steps: string[] = [];
    const ctx = {
      step: {
        run: async (id: string, fn: () => Promise<unknown>) => {
          steps.push(id);
          return fn();
        },
        sendEvent: async () => undefined,
      },
    };
    const outcome = await handler(ctx).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    expect(joelNotice).not.toHaveBeenCalled();
    const deskNotices = notify.mock.calls
      .map(([input]) => input)
      .filter((input) => input.to === WIKI_BUILD_DESK);
    return { commands, steps, deskNotices, emit, outcome };
  }

  test("exit 0 without one JSON object reaches the desk notice and OTEL with redacted stderr", async () => {
    const run = await runHandler({
      edition: () => ({
        stdout: "[wiki] loading private-stdout-content\n",
        stderr: `auth failed: GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`,
      }),
      static: () => {
        throw new Error("static build must not run");
      },
    });
    const expected =
      "build-edition: stdout was not one JSON object: auth failed: GITHUB_TOKEN=[REDACTED]";
    expect(run.commands).toEqual([EDITION_ARGS]);
    expect(run.steps).not.toContain("build-static");
    expect(run.outcome.ok).toBe(false);
    const message = run.deskNotices[0]?.message ?? "";
    expect(message).toContain(`failed: ${expected}`);
    expect(run.emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ success: false, error: expected }),
    );
    const otelError = String(run.emit.mock.calls.at(-1)?.[0].error);
    for (const text of [message, otelError]) {
      expect(text).not.toContain(FAKE_GITHUB_TOKEN);
      expect(text).not.toContain("private");
    }
  });

  test("an edition failure skips the static build and its composed error reaches the desk notice", async () => {
    const run = await runHandler({
      edition: () =>
        execRejection({
          code: 1,
          stdout: JSON.stringify({ state: "failed", error: "gmail quota exceeded" }),
        }),
      static: () => {
        throw new Error("static build must not run");
      },
    });
    expect(run.commands).toEqual([EDITION_ARGS]);
    expect(run.steps).not.toContain("build-static");
    expect(run.outcome.ok).toBe(false);
    expect(run.deskNotices).toHaveLength(1);
    expect(run.deskNotices[0]?.message).toContain(
      "failed: build-edition: exit 1: failed: gmail quota exceeded",
    );
  });

  test("exists on a rejected exit still runs the static build", async () => {
    const run = await runHandler({
      edition: () =>
        execRejection({
          code: 1,
          stdout: JSON.stringify({ state: "exists", editionId: "fixture-edition" }),
        }),
      static: () => ({ stdout: "built", stderr: "" }),
    });
    expect(run.commands).toEqual([EDITION_ARGS, ["run", "build"]]);
    expect(run.steps).toContain("build-static");
    expect(run.outcome).toMatchObject({ ok: true, value: { status: "built" } });
    expect(run.deskNotices).toEqual([]);
  });

  test("a static failure's composed error reaches the desk notice", async () => {
    const run = await runHandler({
      edition: () => ({
        stdout: JSON.stringify({ state: "built", editionId: "fixture-edition" }),
        stderr: "",
      }),
      static: () => execRejection({ code: 1, stderr: "search-index: duplicate id foo" }),
    });
    expect(run.commands).toEqual([EDITION_ARGS, ["run", "build"]]);
    expect(run.outcome.ok).toBe(false);
    expect(run.deskNotices[0]?.message).toContain(
      "failed: build-static: exit 1: stderr:\nsearch-index: duplicate id foo",
    );
  });
});

describe("wiki edition build", () => {
  test("parses edition state and blocked source runs", () => {
    const result = parseEditionBuild(
      JSON.stringify({
        state: {
          editionId: "2026-07-15",
          written: 4,
          loopCount: 3,
          observationCount: 12,
          sourceRuns: [{ status: "complete" }, { status: "blocked", id: "run-2" }],
        },
      }),
    );

    expect(result.editionId).toBe("2026-07-15");
    expect(blockedSourceRuns(result.sourceRuns)).toEqual([{ status: "blocked", id: "run-2" }]);
  });

  test("rejects invalid JSON instead of reporting a successful build", () => {
    expect(() => parseEditionBuild("not json")).toThrow();
  });

  for (const state of ["failed", "cancelled"]) {
    test(`preserves ${state} stdout state and error; copies no source runs or kinds`, () => {
      const result = buildEditionFailure({
        stdout: JSON.stringify({
          state,
          error: "fixture error",
          sourceRuns: [
            { kind: "mail", status: "failed", observations: "private-fixture-content" },
            { kind: "notes", status: "blocked" },
            { kind: "feed", status: "complete" },
          ],
        }),
      });
      expect(result).toEqual({
        ok: false,
        phase: "build-edition",
        state,
        error: `${state}: fixture error`,
      });
      const text = buildNotification({ buildEdition: result, blockedCount: 0 });
      expect(text).toContain(`${state}: fixture error`);
      expect(text).not.toContain("source run kinds");
      for (const leaked of ["mail", "notes", "private-fixture-content"])
        expect(text).not.toContain(leaked);
    });
  }

  test("failed stdout with empty error remains a useful failure", () => {
    expect(
      buildEditionFailure({ stdout: JSON.stringify({ state: "failed", error: "" }) }),
    ).toMatchObject({ ok: false, state: "failed", error: "failed: no error text" });
  });

  test("exists on non-zero exit remains success", () => {
    expect(
      buildEditionFailure({
        stdout: JSON.stringify({ state: "exists", editionId: "fixture-edition" }),
      }),
    ).toMatchObject({ ok: true, state: "exists", editionId: "fixture-edition" });
  });

  test("static failure includes only the last 1,500 stderr characters", () => {
    const result = buildStaticFailure(
      Object.assign(new Error("Command failed"), {
        stderr: `${"x".repeat(1_700)}vite adapter failed`,
      }),
    );
    expect(result).toMatchObject({ ok: false, phase: "build-static" });
    if (result.ok) throw new Error("expected failure");
    expect(result.error).toEndWith(`${"x".repeat(1_481)}vite adapter failed`);
    expect(result.error).not.toContain("x".repeat(1_482));
  });

  /** wikiEditionBuild has retries: 1, so each step gets two attempts. */
  const MAX_ATTEMPTS = 2;

  /** Fixed build results; other steps run with Inngest's retry and memoization semantics. */
  function fixtureRun(build: unknown, staticResult: unknown = build) {
    const handler = (wikiEditionBuild as unknown as { fn: (ctx: unknown) => Promise<unknown> }).fn;
    const sends: Array<[string, unknown]> = [];
    const steps: string[] = [];
    const memo = new Map<string, { data: unknown } | { error: StepError }>();
    const ctx = {
      runId: "fixture-build-run",
      step: {
        run: async (id: string, fn: () => Promise<unknown>) => {
          steps.push(id);
          if (id === "build-edition") return build;
          if (id === "build-static") return staticResult;
          if (id === "compose-morning-receipt") return "fixture morning receipt";
          const saved = memo.get(id);
          if (saved && "error" in saved) throw saved.error;
          if (saved) return saved.data;
          // Inngest 3.54.2: a retriable step error goes back to the server for
          // another attempt; NonRetriableError or the last attempt fails the step,
          // which then rejects in the handler as a StepError with name and message only.
          for (let attempt = 0; ; attempt++) {
            try {
              const data = await fn();
              memo.set(id, { data });
              return data;
            } catch (thrown) {
              const error = thrown as Error;
              if (error.name !== "NonRetriableError" && attempt + 1 < MAX_ATTEMPTS) continue;
              const failed = new StepError(id, { name: error.name, message: error.message });
              memo.set(id, { error: failed });
              throw failed;
            }
          }
        },
        sendEvent: async (id: string, payload: unknown) => {
          sends.push([id, payload]);
        },
      },
    };
    return { run: () => handler(ctx), sends, steps };
  }

  const failedBuild = () =>
    buildEditionFailure({
      stdout: JSON.stringify({
        state: "failed",
        error: "fixture error",
        sourceRuns: [{ kind: "mail", status: "blocked" }],
      }),
    });
  const blockedBuild = () =>
    parseEditionBuild(
      JSON.stringify({
        state: "built",
        editionId: "fixture-edition",
        sourceRuns: [{ kind: "mail", status: "blocked" }],
      }),
    );

  test("a failed build notifies the desk once, never Joel, and the run keeps the build error", async () => {
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const joelNotice = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    const fixture = fixtureRun(failedBuild());

    await expect(fixture.run()).rejects.toThrow("failed: fixture error");
    // Inngest retries the function after the build error; the notice step is memoized.
    await expect(fixture.run()).rejects.toThrow("failed: fixture error");

    expect(joelNotice).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    // A failed edition copies no source runs, so its receipt counts none.
    expect(notify).toHaveBeenLastCalledWith({
      to: "capture-perf/capture-perf-desk",
      source: "wiki-edition-build",
      summary: "Wiki edition build failed",
      message: expect.stringContaining("blocked source runs: 0"),
    });
    const message = notify.mock.calls[0]?.[0].message ?? "";
    expect(message).toContain("failed: build-edition: failed: fixture error");
    expect(message).not.toContain("mail");
    expect(fixture.steps).toContain("notify-wiki-edition-build-receipt");
    expect(fixture.sends).toEqual([]);
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: "build-edition: failed: fixture error",
        metadata: expect.objectContaining({ buildState: "failed", failedSourceRunKinds: [] }),
      }),
    );
  });

  test("blocked source runs notify the desk, not quiet, and the run still resolves", async () => {
    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const joelNotice = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    const fixture = fixtureRun(blockedBuild());

    await expect(fixture.run()).resolves.toEqual({
      status: "blocked",
      editionId: "fixture-edition",
      blockedSourceRunCount: 1,
      sourceRunCount: 1,
      notice: { sent: true },
    });
    expect(fixture.sends.map(([id]) => id)).toEqual(["wiki-edition-built"]);
    expect(joelNotice).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith({
      to: "switchboard/ea",
      source: "wiki-edition-build",
      summary: "Wiki edition built",
      message: "fixture morning receipt",
    });
    expect(notify).toHaveBeenLastCalledWith({
      to: "capture-perf/capture-perf-desk",
      source: "wiki-edition-build",
      summary: "Wiki edition built with 1 blocked source run",
      message: expect.stringContaining("blocked source runs: 1"),
    });
    expect(notify.mock.calls.at(-1)?.[0].message).toContain("source run kinds: blocked: mail");
  });

  /** The desk notice rejects `times` times (Infinity: always); everything else sends. */
  function deskRejects(error: Error, times = Number.POSITIVE_INFINITY) {
    let failures = 0;
    return spyOn(notification, "notifyAgent").mockImplementation(async (input) => {
      if (input.to === WIKI_BUILD_DESK && failures < times) {
        failures++;
        throw error;
      }
    });
  }
  const deskCalls = (notify: { mock: { calls: Array<[{ to: string }, ...unknown[]]> } }) =>
    notify.mock.calls.filter(([input]) => input.to === WIKI_BUILD_DESK).length;

  test("a definite notice failure is retried, then sent", async () => {
    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const lease = new notification.NotifyAgentError("lease_held", 4);

    let notify = deskRejects(lease, 1);
    const failed = fixtureRun(failedBuild());
    await expect(failed.run()).rejects.toThrow("failed: fixture error");
    await expect(failed.run()).rejects.toThrow("failed: fixture error");
    expect(deskCalls(notify)).toBe(2);
    mock.restore();

    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    notify = deskRejects(lease, 1);
    await expect(fixtureRun(blockedBuild()).run()).resolves.toMatchObject({
      status: "blocked",
      notice: { sent: true },
    });
    expect(deskCalls(notify)).toBe(2);
  });

  test("a notice that keeps failing still ends the run with the build error", async () => {
    for (const [error, code] of [
      [new notification.NotifyAgentError("lease_held", 4), "lease_held"],
      [new notification.NotifyAgentError("refused", 2), "refused"],
      [new notification.NotifyAgentError("spawn_failed"), "spawn_failed"],
      [new Error("fixture notice crash"), "unexpected"],
    ] as const) {
      spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
      let notify = deskRejects(error);
      const failed = fixtureRun(failedBuild());
      await expect(failed.run()).rejects.toThrow("failed: fixture error");
      await expect(failed.run()).rejects.toThrow("failed: fixture error");
      expect(deskCalls(notify)).toBe(MAX_ATTEMPTS);
      mock.restore();

      spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
      notify = deskRejects(error);
      await expect(fixtureRun(blockedBuild()).run()).resolves.toMatchObject({
        status: "blocked",
        notice: { sent: false, code },
      });
      expect(deskCalls(notify)).toBe(MAX_ATTEMPTS);
      mock.restore();
    }
  });

  test("an uncertain notice is not resent and the run keeps the build error", async () => {
    for (const [error, code] of [
      [new notification.NotifyAgentUncertainError("uncertain", 3), "uncertain"],
      [new notification.NotifyAgentUncertainError("timeout"), "timeout"],
    ] as const) {
      spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
      let notify = deskRejects(error);
      const failed = fixtureRun(failedBuild());
      await expect(failed.run()).rejects.toThrow("failed: fixture error");
      await expect(failed.run()).rejects.toThrow("failed: fixture error");
      expect(deskCalls(notify)).toBe(1);
      mock.restore();

      spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
      notify = deskRejects(error);
      await expect(fixtureRun(blockedBuild()).run()).resolves.toMatchObject({
        status: "blocked",
        notice: { sent: false, code },
      });
      expect(deskCalls(notify)).toBe(1);
      mock.restore();
    }
  });

  test("a clean build is unchanged: morning receipt only, no desk notice", async () => {
    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const joelNotice = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    const fixture = fixtureRun(
      parseEditionBuild(JSON.stringify({ state: "built", editionId: "fixture-edition" })),
    );
    await expect(fixture.run()).resolves.toEqual({
      status: "built",
      editionId: "fixture-edition",
      blockedSourceRunCount: 0,
      sourceRunCount: 0,
    });
    expect(fixture.sends.map(([id]) => id)).toEqual(["wiki-edition-built"]);
    expect(fixture.steps).toContain("notify-morning-receipt");
    expect(fixture.steps).not.toContain("notify-wiki-edition-build-receipt");
    expect(joelNotice).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith({
      to: "switchboard/ea",
      source: "wiki-edition-build",
      summary: "Wiki edition built",
      message: "fixture morning receipt",
    });
    const uncertain = new notification.NotifyAgentUncertainError("uncertain", 3);
    notify.mockRejectedValueOnce(uncertain);
    const clean = parseEditionBuild(
      JSON.stringify({ state: "built", editionId: "fixture-edition" }),
    );
    // Unchanged: an uncertain morning receipt still fails the run, unretried.
    const morning = fixtureRun(clean);
    const rejection = await morning.run().catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(StepError);
    expect((rejection as StepError).message).toBe(uncertain.message);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  test("static failure details reach build telemetry and the desk notice", async () => {
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const build = parseEditionBuild(
      JSON.stringify({ state: "built", editionId: "fixture-edition" }),
    );
    const failure = buildStaticFailure(
      Object.assign(new Error("Static build failed"), { stderr: "vite adapter fixture error" }),
    );
    const fixture = fixtureRun(build, failure);
    await expect(fixture.run()).rejects.toThrow("vite adapter fixture error");
    expect(fixture.sends).toEqual([]);
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: expect.stringContaining("vite adapter fixture error"),
        metadata: expect.objectContaining({
          staticError: expect.stringContaining("vite adapter fixture error"),
        }),
      }),
    );
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "capture-perf/capture-perf-desk",
        summary: "Wiki edition build failed",
        message: expect.stringContaining("vite adapter fixture error"),
      }),
    );
  });

  test("builds a bounded failure receipt", () => {
    expect(
      buildNotification({
        buildEdition: { ok: false, phase: "build-edition", error: "boom" },
        blockedCount: 0,
      }),
    ).toBe("wiki edition build receipt\nfailed: build-edition: boom\nblocked source runs: 0");
  });
});
