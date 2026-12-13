import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as notification from "../../lib/notify-agent";
import * as joel from "../../lib/notify-joel";
import * as telemetry from "../../observability/emit";
import { __wikiEditionBuildTestUtils, wikiEditionBuild } from "./wiki-edition-build";
import {
  mainRedactJoelMessage,
  mainRedactSecrets,
  mainRedactStream,
} from "./wiki-redaction-main.fixture";

const {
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
    expect(edition).toBe("timeout after 600s (600000ms, SIGTERM): still fetching gmail");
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
    expect(timedOutJson).toStartWith("timeout after 600s (600000ms, SIGTERM): failed: zzz");
  });
});

describe("wiki edition build follow-ups after the sixth review", () => {
  test("exit 0 with stdout that is not one JSON object gives the stderr tail, never stdout", async () => {
    const stdoutCases = [
      "private-plain-stdout\n",
      '{"state":"built","message":"private-truncated',
      '["private-array"]',
      `[wiki] private-preamble\n${JSON.stringify({ state: "built" })}`,
    ];
    for (const stdout of stdoutCases) {
      const withStderr = errorOf(
        await runBuildEdition(async () => ({
          stdout,
          stderr: "warn: gmail token near expiry\nerror: edition writer crashed",
        })),
      );
      expect({ stdout, text: withStderr }).toEqual({
        stdout,
        text: "stdout was not one JSON object: warn: gmail token near expiry\nerror: edition writer crashed",
      });
      expect(withStderr).not.toContain("private");
      const leaky = errorOf(
        await runBuildEdition(async () => ({
          stdout,
          stderr: `auth ${FAKE_BEARER} at /home/alice/Code/clients/wiki.ts`,
        })),
      );
      expect(leaky).toBe("stdout was not one JSON object: auth Bearer [REDACTED] at wiki.ts");
      const silent = errorOf(await runBuildEdition(async () => ({ stdout, stderr: "" })));
      expect(silent).toBe("stdout was not one JSON object: no error text");
    }
  });

  test("failure paths read only the allowlisted JSON fields, never sourceRuns", async () => {
    const failures = [
      { state: "failed", error: "gmail quota", phase: "fetch", editionId: "e1" },
      { state: "cancelled", error: "stopped" },
    ];
    for (const payload of failures) {
      for (const rejected of [false, true]) {
        const read = new Set<string>();
        const trap = new Proxy(
          { ...payload, sourceRuns: [{ kind: "private-kind", status: "failed" }] },
          {
            get(target, key, receiver) {
              if (typeof key === "string") read.add(key);
              return Reflect.get(target, key, receiver);
            },
          },
        );
        // The function parses stdout exactly once; hand it the trap for that parse.
        spyOn(JSON, "parse").mockImplementationOnce(() => trap);
        const exec = rejected
          ? rejectingExec(execRejection({ code: 1, stdout: "{}" })).exec
          : async () => ({ stdout: "{}", stderr: "" });
        const result = await runBuildEdition(exec);
        mock.restore();
        expect(result.ok).toBe(false);
        expect(result).not.toHaveProperty("sourceRuns");
        const allowed = new Set(["state", "error", "editionId", "phase"]);
        expect({
          payload,
          rejected,
          outside: [...read].filter((key) => !allowed.has(key)),
        }).toEqual({ payload, rejected, outside: [] });
      }
    }
  });

  test("a long path split for the redactor never leaves a private directory as a basename", () => {
    // No whitespace in the first 1,400 characters, so the old splitter cut the
    // path at its last `/` there and redacted `/home/.../client-secret-dir` alone.
    const stderr = `at=/home/alice/Code/client-secret-dir/${"a".repeat(1_400)}/file.ts:7 failed`;
    for (const text of [
      errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
      errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
    ]) {
      expect(text).not.toContain("client-secret-dir");
      expect(text).not.toContain("/home");
      expect(text).toEndWith("at=file.ts:7 failed");
    }
    // Many paths in one long line: each keeps only its basename.
    const many = Array.from({ length: 80 }, (_, i) => `/srv/private-${i}/page-${i}.svx`).join(" ");
    const manyError = errorOf(buildEditionFailure(execRejection({ code: 1, stderr: many })));
    expect(manyError).not.toContain("private-");
    expect(manyError).toContain("page-0.svx page-1.svx");
    expect(manyError).toEndWith("page-78.svx page-79.svx");
    // Project-relative paths stay: they name the failing wiki page, not the machine.
    const relative = errorOf(
      buildStaticFailure(
        execRejection({
          code: 1,
          stderr:
            "prerender failed: brain/projects/foo.svx (from /home/alice/Code/joelclaw-wiki/src/x.ts)",
        }),
      ),
    );
    expect(relative).toBe("exit 1: stderr:\nprerender failed: brain/projects/foo.svx (from x.ts)");
  });

  test("a wall-clock step cannot turn a signal kill into a timeout, or the reverse", async () => {
    const killed = execRejection({ killed: true, signal: "SIGTERM", stderr: "stopping" });
    const built = parseEditionBuild(JSON.stringify({ state: "built", editionId: "e" }));
    // The wall clock jumps forward an hour mid-run; the real run lasts milliseconds.
    let wall = 1_000_000;
    spyOn(Date, "now").mockImplementation(() => {
      wall += 3_600_000;
      return wall;
    });
    expect(errorOf(await runBuildEdition(rejectingExec(killed).exec))).toBe(
      "signal SIGTERM: stopping",
    );
    expect(errorOf(await runBuildStatic(built, rejectingExec(killed).exec))).toBe(
      "signal SIGTERM: stderr:\nstopping",
    );
    mock.restore();
    // The wall clock steps back an hour on every read, while the monotonic
    // clock shows the full limit passed: a real timeout stays a timeout.
    const realNow = performance.now.bind(performance);
    const monotonicAfter = (elapsedMs: number) => {
      let calls = 0;
      const base = realNow();
      return () => (calls++ === 0 ? base : base + elapsedMs);
    };
    let backward = 1_000_000_000_000;
    spyOn(Date, "now").mockImplementation(() => {
      backward -= 3_600_000;
      return backward;
    });
    const firstRead = Date.now();
    expect(Date.now()).toBeLessThan(firstRead);
    const perfNow = spyOn(performance, "now");
    perfNow.mockImplementation(monotonicAfter(limits.COMMAND_TIMEOUT_MS));
    expect(errorOf(await runBuildEdition(rejectingExec(killed).exec))).toBe(
      "timeout after 600s (600000ms, SIGTERM): stopping",
    );
    perfNow.mockImplementation(monotonicAfter(limits.SITE_BUILD_TIMEOUT_MS));
    expect(errorOf(await runBuildStatic(built, rejectingExec(killed).exec))).toBe(
      "timeout after 1800s (1800000ms, SIGTERM): stderr:\nstopping",
    );
  });
});

describe("wiki edition build redaction, blind review round 1", () => {
  const { redactFull } = __wikiEditionBuildTestUtils;
  const MARK_OPEN = String.fromCharCode(0xe002);
  const MARK_CLOSE = String.fromCharCode(0xe003);

  test("a kept basename has its email address, token and IP redacted", () => {
    const stderr = [
      `open failed: /home/alice/secret/joel@example.com-${FAKE_GITHUB_TOKEN}.log`,
      "rotate failed: /var/log/hosts/10.0.0.7.log",
    ].join("\n");
    for (const text of [
      errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
      errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
    ]) {
      for (const leak of ["joel@", "example.com", FAKE_GITHUB_TOKEN, "/Users", "10.0.0.7"])
        expect(text).not.toContain(leak);
      expect(text).toContain("open failed: [email]-[REDACTED].log");
      expect(text).toEndWith("rotate failed: [address].log");
    }
  });

  test("an address straddling the old 1,400-character cut is redacted whole", () => {
    const pad = (n: number) => "w".repeat(n);
    const cases = [
      // "exampl|e.com": the old hard cut fell inside the domain.
      {
        line: `${pad(1_388)}=joel@example.com;end`,
        leaks: ["joel", "exampl"],
        kept: "[email];end",
      },
      // "10.20|.30.40": neither half looked like an IPv4 address.
      { line: `${pad(1_394)}=10.20.30.40;end`, leaks: ["10.20", "30.40"], kept: "=[address];end" },
      // "ssh |host-a": the old whitespace cut separated ssh from its host.
      { line: `${pad(1_395)} ssh host-a end`, leaks: ["host-a"], kept: " ssh [host] end" },
    ];
    for (const { line, leaks, kept } of cases) {
      expect(line.length).toBeGreaterThan(1_400);
      for (const text of [
        errorOf(buildEditionFailure(execRejection({ code: 1, stderr: line }))),
        errorOf(buildStaticFailure(execRejection({ code: 1, stderr: line }))),
      ]) {
        for (const leak of leaks) expect(text).not.toContain(leak);
        expect(text).toEndWith(kept);
      }
    }
  });

  test("a line far past the cut keeps every basename and no marker", () => {
    // 400 paths: well over 1,400 characters even after masking, with markers
    // on both sides of the old cut. A marker-shaped sequence in the input is
    // stripped, never resolved to a basename.
    const paths = Array.from({ length: 400 }, (_, i) => `/home/alice/p${i}/f${i}.ts`);
    const line = `${MARK_OPEN}3${MARK_CLOSE} ${paths.join(" ")}`;
    const redacted = redactFull(line);
    expect(redacted).toBe(`3 ${paths.map((_, i) => `f${i}.ts`).join(" ")}`);
    expect(redacted.length).toBeGreaterThan(1_400);
    for (const marker of [MARK_OPEN, MARK_CLOSE]) expect(redacted).not.toContain(marker);
    const tail = errorOf(buildEditionFailure(execRejection({ code: 1, stderr: line })));
    expect(tail).toEndWith("f398.ts f399.ts");
    expect(tail).not.toContain("/home");
  });

  test("the one-pass redactor matches main's frozen pipeline on short lines", () => {
    // Guards drift against main 85304a79's own redactSecrets and
    // redactJoelMessage (a frozen copy), not the candidate's redactSecrets.
    const fixtures = [
      "at /home/alice/Code/joelclaw-wiki/src/cli/wiki.ts:42",
      "open 'C:\\Users\\joel\\x.txt' failed",
      "see ~/Code/x/y.md, then ./a/b.ts and ../c/d.ts.",
      '"/srv/with space/file.txt" missing',
      "fetch https://example.com/a?b=c failed",
      "connect 10.0.0.12:5432 refused",
      "listen [fe80::1%eth0]:80 and ::1 and 2001:db8::7",
      "time 12:30:45 abc:def deadbeef",
      "host=host-a hostname: host-b ssh alice@host-c",
      "on host-d failed; on host-e unreachable",
      "host-a.example.net:/srv/x and 10.0.0.1:/var/y",
      "`code` with\u0007bell\u007fdel\ttab",
      "brain/projects/foo.svx (from wiki.ts) vite built in 41s",
      "tail /var/log/host-a.example.net.log failed!!",
    ];
    for (const line of fixtures) {
      // The frozen copy still matches the live redactJoelMessage, which this
      // branch leaves unchanged.
      expect(mainRedactJoelMessage(line)).toBe(joel.redactJoelMessage(line));
      expect({ line, out: redactFull(line) }).toEqual({
        line,
        out: mainRedactJoelMessage(mainRedactSecrets(line)),
      });
    }
  });

  test("a 1 MB line redacts in linear time", () => {
    // Shapes that made the unanchored IPv6, email and host-before-path rules
    // quadratic (minutes per MB). Long runs of dots or dashes are left out:
    // redactSecrets' scheme://user:pass@ pattern is quadratic on them, a
    // separate issue outside this file.
    for (const blob of [
      "a1".repeat(500_000),
      "q".repeat(1_000_000),
      "x@".repeat(500_000),
      "a:".repeat(500_000),
      "x=1;".repeat(250_000),
    ]) {
      const started = performance.now();
      redactFull(blob);
      expect(performance.now() - started).toBeLessThan(3_000);
    }
  });
});

describe("wiki edition build redaction, blind review round 2", () => {
  const { redactFull } = __wikiEditionBuildTestUtils;
  const BEL = String.fromCharCode(7);

  test("a control character inside an address cannot hide it from the rules", () => {
    const stderr = [
      `connect 10.0.${BEL}0.12:5432 refused`,
      `mail joel@exa${BEL}mple.com bounced`,
      `open /home/alice/joel@exa${BEL}mple.com-${BEL}1.log`,
    ].join("\n");
    for (const text of [
      redactFull(stderr),
      errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
      errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
    ]) {
      for (const leak of ["10.0.0.12", "joel", "example.com", BEL])
        expect(text).not.toContain(leak);
      expect(text).toContain("connect [address]:5432 refused");
      expect(text).toContain("mail [email] bounced");
      // `example.com-1.log` is itself a domain shape, so the whole basename goes.
      expect(text).toEndWith("open [email]");
    }
  });

  test("a 1 MB path ending in a long punctuation run redacts in linear time", () => {
    for (const line of [
      `/home/alice/a/${"!".repeat(1_000_000)}x`,
      `at /home/alice/b/${")".repeat(500_000)}y and /srv/c/${".".repeat(500_000)}z`,
    ]) {
      const started = performance.now();
      const redacted = redactFull(line);
      expect(performance.now() - started).toBeLessThan(500);
      expect(redacted).not.toContain("/home");
    }
    // Trailing punctuation is still split off the basename and kept.
    expect(redactFull("see /home/alice/c/wiki.ts:42!).")).toBe("see wiki.ts:42!).");
  });

  test("a host-shaped basename is kept, as redactJoelMessage keeps it", () => {
    // Pinned current behaviour: the host rule would also eat `wiki.ts`, so
    // basenames skip it. Only the directories are removed.
    const line = "tail /var/log/host-a.example.net.log failed";
    expect(redactFull(line)).toBe("tail host-a.example.net.log failed");
    expect(redactFull(line)).toBe(joel.redactJoelMessage(line));
  });
});

describe("wiki edition build redaction, round 3", () => {
  const { redactFull } = __wikiEditionBuildTestUtils;
  const joiners = {
    backtick: "`",
    "U+E000": String.fromCharCode(0xe000),
    "U+E001": String.fromCharCode(0xe001),
    "zero-width space": String.fromCharCode(0x200b),
  };

  // One test per character and address shape, so each fails on its own.
  const shapes = [
    [
      "email local part",
      (j: string) => `mail joel${j}@example.com bounced`,
      "mail [email] bounced",
    ],
    ["email domain", (j: string) => `mail joel@exa${j}mple.com bounced`, "mail [email] bounced"],
    ["IPv4", (j: string) => `connect 10.0${j}.0.12 refused`, "connect [address] refused"],
    [
      "IPv4 with port",
      (j: string) => `connect 10.0.0${j}.12:5432 refused`,
      "connect [address]:5432 refused",
    ],
  ] as const;
  for (const [name, joiner] of Object.entries(joiners)) {
    for (const [shape, line, expected] of shapes) {
      test(`a ${name} inside an ${shape} cannot hide it`, () => {
        const stderr = line(joiner);
        expect(redactFull(stderr)).toBe(expected);
        expect(errorOf(buildEditionFailure(execRejection({ code: 1, stderr })))).toBe(
          `exit 1: ${expected}`,
        );
        expect(errorOf(buildStaticFailure(execRejection({ code: 1, stderr })))).toBe(
          `exit 1: stderr:\n${expected}`,
        );
      });
    }
  }

  test("restoring a basename cannot rebuild an address around it", () => {
    // The quoted path's basename is `0`; put back between `10.` and `.0.12`
    // after the rules ran, it used to rebuild the address.
    expect(redactFull("connect 10.'/a/0'.0.12 refused")).toBe("connect [address] refused");
    expect(redactFull("mail joel'/a/x'@example.com")).not.toContain("example.com");
  });

  test("our own markers and backtick-quoted paths stay handled", () => {
    // Regression guards; these already held before this round.
    for (const marker of [String.fromCharCode(0xe002), String.fromCharCode(0xe003)]) {
      expect(redactFull(`connect 10.0${marker}.0.12 refused`)).toBe("connect [address] refused");
      expect(redactFull(`${marker}0${marker} /home/alice/a/b.ts`)).toBe("0 b.ts");
    }
    expect(redactFull("see `/home/alice/x/y.ts` for details")).toBe("see y.ts for details");
  });
});

describe("wiki edition build redaction, round 4", () => {
  const { redactFull } = __wikiEditionBuildTestUtils;
  /** Main 85304a79's redaction of one short line (frozen copy): redactSecrets, then redactJoelMessage. */
  const mainRedact = (line: string) => mainRedactJoelMessage(mainRedactSecrets(line));
  // Built from pieces so no key shape sits in source.
  const ACCESS_KEY_ID = ["AK", "IA", "QZ7MP2LX", "9TK4WB8R"].join("");
  const LONG_ZONE = "eth".repeat(40);
  const BEL = String.fromCharCode(7);
  const both = (stderr: string) => [
    redactFull(stderr),
    errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
    errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
  ];

  test("item 1: a backtick-quoted path with a space keeps only its basename", () => {
    const stderr = "see `/home/alice/Private Client/draft.ts` now";
    expect(mainRedact(stderr)).toBe("see draft.ts now");
    for (const text of both(stderr)) {
      for (const leak of ["/home", "alice", "Private", "Client"]) expect(text).not.toContain(leak);
      expect(text).toEndWith("see draft.ts now");
    }
  });

  test("item 2: a joiner after an access key ID still ends it for the secret rule", () => {
    const stderr = `id ${ACCESS_KEY_ID}\`x`;
    expect(mainRedact(stderr)).toBe("id [REDACTED]x");
    for (const text of both(stderr)) {
      expect(text).not.toContain(ACCESS_KEY_ID);
      expect(text).toEndWith("id [REDACTED]x");
    }
  });

  test("item 4: an IPv6 address whose zone runs past 100 characters is redacted", () => {
    const stderr = `listen [fe80::1%${LONG_ZONE}]:80`;
    expect(stderr.length).toBeGreaterThan(100);
    expect(mainRedact(stderr)).toBe("listen [address]:80");
    for (const text of both(stderr)) {
      expect(text).not.toContain("fe80");
      expect(text).toEndWith("listen [address]:80");
    }
  });

  test("item 5: a restored basename cannot assemble an access key ID", () => {
    // The quoted path's basename is the middle of the key; put back between
    // the two halves after the secret passes, it used to rebuild the key.
    const stderr = `id ${ACCESS_KEY_ID.slice(0, 10)}'/tmp/${ACCESS_KEY_ID.slice(10, 14)}'${ACCESS_KEY_ID.slice(14)} x`;
    for (const text of both(stderr)) {
      expect(text).not.toContain(ACCESS_KEY_ID);
      expect(text).toEndWith("id [REDACTED] x");
    }
  });

  test("joiners stay boundaries for the rules main ran with them in place", () => {
    // Removed first, the joiner glued each value to its neighbour and no
    // rule matched: the address, the whole home path and the host showed.
    expect(redactFull("a`10.0.0.12 and 10.0.0.12`a")).toBe("a[address] and [address]a");
    expect(redactFull(`x${BEL}/home/alice/q.ts`)).toBe("xq.ts");
    expect(redactFull("x`host=build-a")).toBe("xhost=[host]");
  });

  test("a joined value cannot swallow the start of a path main redacted", () => {
    // Joined, the zone `eth0C` takes the `C` of `C:\`; the path is hidden
    // with the address rather than left without its drive letter.
    const stderr = `ip fe80::1%eth0${BEL}C:\\Users\\bob\\x.txt`;
    expect(mainRedact(stderr)).toBe("ip [address]x.txt");
    for (const text of both(stderr)) {
      for (const leak of ["Users", "bob", "fe80"]) expect(text).not.toContain(leak);
    }
  });

  test("a bare path through a quoted path's marker keeps the inner basename hidden, as main did", () => {
    // Main restored markers in one pass, so the inner `r.ts` never came back.
    const line = "./x/y.ts'/home/alice/p q/r.ts'tail";
    expect(mainRedactStream(line)).not.toContain("r.ts");
    expect(redactFull(line)).toBe("y.ts[path]tail");
    expect(redactFull(`${line}${BEL}`)).toBe("y.ts[path]tail");
  });
});

describe("wiki edition build redaction, round 5", () => {
  const { redactFull } = __wikiEditionBuildTestUtils;
  const BEL = String.fromCharCode(7);
  const NUL = String.fromCharCode(0);
  const ZWSP = String.fromCharCode(0x200b);
  const SOFT_HYPHEN = String.fromCharCode(0xad);
  const PRIVATE_USE = String.fromCharCode(0xe000);
  // Built from pieces so no key shape sits in source.
  const ACCESS_KEY_ID = ["AK", "IA", "QZ7MP2LX", "9TK4WB8R"].join("");
  const LONG_ZONE = "eth".repeat(40);
  const both = (stderr: string) => [
    redactFull(stderr),
    errorOf(buildEditionFailure(execRejection({ code: 1, stderr }))),
    errorOf(buildStaticFailure(execRejection({ code: 1, stderr }))),
  ];
  /** What a reader sees: joiners and control characters gone. */
  const seen = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Co}`]/gu, "");
  const LABELS = /\[(?:REDACTED|address|host|email|path)\]/gu;

  test("item 1: a URL credential cannot take a path's closing quote", () => {
    // The wider credential rule (any run start, here `9://`) used to run
    // before the path rules and swallow the closing `'`, so the quoted path
    // fell apart and showed `Private Client`. The path rules now see main's
    // secrets output; the wider rule's span is hidden after them.
    const stderr = "see '/home/Private Client/draft 9://u:abcdefgh'@tail";
    expect(mainRedactStream(stderr)).toBe("see u:abcdefgh@tail");
    for (const text of both(stderr)) {
      for (const leak of ["/home", "Private", "Client", "draft", "abcdefgh"])
        expect(text).not.toContain(leak);
      expect(text).toEndWith("see [REDACTED]tail");
    }
  });

  test("item 1: the wider credential rule cannot change what the URL, path or key rules see", () => {
    const cases = [
      // `x_https`: main's URL rule hid the whole URL; replacing the
      // credential first took its scheme and left `private-dir` showing.
      ["x_https://u:secret1@example.com/private-dir/file", ["private", "example", "secret1"]],
      // `password=` took the whole value on main; a credential label in
      // front of it is not a secret value, so `hostx` showed.
      ["password=9://u:abcdefgh@hostx", ["hostx", "abcdefgh"]],
    ] as const;
    for (const [stderr, leaks] of cases) {
      for (const leak of leaks) expect(seen(mainRedactStream(stderr))).not.toContain(leak);
      for (const text of both(stderr)) for (const leak of leaks) expect(text).not.toContain(leak);
    }
  });

  test("item 1: the wider rule still hides credentials main's rule missed", () => {
    for (const stderr of [
      "connect DB_postgres://dbuser:abcdefgh@host-a/app failed",
      "connect 9://dbuser:pa'ssword9@host-a failed",
    ]) {
      for (const text of both(stderr)) {
        expect(text).not.toContain("dbuser");
        expect(text).not.toContain("ssword9");
        expect(text).not.toContain("abcdefgh");
      }
    }
  });

  // Item 2: a joiner between a key and its value. Each shape on its own, so
  // each fails on its own; the whole match is hidden, key and joiner too.
  const keyed = [
    ["host= BEL value", `host=${BEL}build-a`, "build-a"],
    ["a joiner inside the key", `ho${BEL}st=build-a`, "build-a"],
    ["hostname: ZWSP value", `hostname:${ZWSP}host-b`, "host-b"],
    ["ssh BEL host", `ssh ${BEL}host-c`, "host-c"],
    ["ssh BEL user@host", `ssh ${BEL}alice@host-c`, "host-c"],
    ["on BEL host failed", `on ${BEL}host-d failed`, "host-d"],
    ["on host BEL failed", `on host-d${BEL} failed`, "host-d"],
    ["on host fai-BEL-led", `on host-d fai${BEL}led`, "host-d"],
  ] as const;
  for (const [name, stderr, host] of keyed) {
    test(`item 2: ${name} hides the host`, () => {
      for (const text of both(stderr)) {
        expect(text).not.toContain(host);
        expect(text).not.toContain(BEL);
        expect(text).toEndWith("[host]");
      }
    });
  }

  test("main's last secrets pass is replayed before masks remove its key", () => {
    // Main's phaseError ran redactSecrets over text with the backticks
    // gone, so `Bearer` met its value again. The joined `ssh` match takes
    // `Bearer` into its own mask; the replayed pass still hides the value.
    const bearer = ["Bearer ", "k7Lmk7", "`", "Lmk7Lmk7Lmk7Lm"].join("");
    const stderr = `ssh alice@host-c\`${bearer}`;
    expect(mainRedactStream(stderr)).toBe("ssh [host]Bearer [REDACTED]");
    for (const text of both(stderr)) {
      expect(text).not.toContain("k7Lm");
      expect(text).not.toContain("host-c");
    }
  });

  test("an email rule cannot take the verb `on <host> failed` needs", () => {
    const stderr = "on build-z unreachable@host-z.example.com:/srv/x";
    expect(mainRedactStream(stderr)).toBe("on [host] unreachable@[host]:x");
    for (const text of both(stderr)) {
      for (const leak of ["build-z", "example"]) expect(text).not.toContain(leak);
      expect(text).toEndWith("on [host] unreachable@[host]:x");
    }
  });

  test("cutting a path after a label cannot take a key word main's last secrets pass used", () => {
    // Main left this Windows path alone (a word character before it), so
    // `Secretdir` stayed and its last secrets pass took `Secret` as a key
    // word. Cutting the path after `[email]` to its basename before that
    // pass would remove the word and show the value.
    const value = "ab12".repeat(9);
    const stderr = `joel@example.com/C:\\Users\\bob\\Secretdir\\x.txt_~/Code/proj/inner/y.mdkey ${value}`;
    expect(mainRedactStream(stderr)).not.toContain(value);
    for (const text of both(stderr)) {
      for (const leak of [value, "joel", "example"]) expect(text).not.toContain(leak);
    }
  });

  test("a secret a joiner split, or a path a joiner broke, is hidden whole", () => {
    // d9c1b606 hid these by removing joiners first; the rules with joiners in
    // place do not see them, so the joined text is checked as well.
    const cases = [
      [`key ab12ab12ab12ab12${BEL}ab12ab12ab12ab12ab12 end`, ["ab12ab12"]],
      ["open C:\\U`sers\\bob\\Secretdir\\x.txt", ["Users", "bob", "Secretdir"]],
      ["open ~/Code/pro`j/inner/y.md", ["Code", "inner", "proj"]],
      [`see '${SOFT_HYPHEN}/home/alice/Private Clie${BEL}nt/draft.ts'`, ["alice", "Private"]],
      [`x/host-z.example.com${ZWSP}:/srv/mountdir`, ["example"]],
    ] as const;
    for (const [stderr, leaks] of cases) {
      for (const text of both(stderr)) for (const leak of leaks) expect(text).not.toContain(leak);
    }
  });

  test("a path that starts after a label keeps only its basename", () => {
    // After `[address]` (or a secret's label), `/private-dir/file` starts a
    // path; main saw `10.0.0.12/...`, a word character before the slash.
    const stderr = "connect postgres://u:abcdefgh@10.0.0.12/private-dir/file now";
    for (const text of both(stderr)) {
      expect(text).not.toContain("private-dir");
      expect(text).toEndWith("connect [REDACTED][address]file now");
    }
    const split = `${ACCESS_KEY_ID.slice(0, 6)}${BEL}${ACCESS_KEY_ID.slice(6)}//home/alice/notes.md`;
    for (const text of both(split)) {
      for (const leak of ["home", "alice", ACCESS_KEY_ID.slice(6)])
        expect(text).not.toContain(leak);
      expect(text).toEndWith("[REDACTED]notes.md");
    }
  });

  test("a redactJoelMessage marker in the input is hidden as main hid it", () => {
    // Main restored `<U+E000>6<U+E001>` as an unknown basename; dropping the
    // private-use characters instead rejoined the address around the 6.
    const stderr = `ip 192.1${PRIVATE_USE}6${String.fromCharCode(0xe001)}8.4.40${BEL}token`;
    for (const text of both(stderr)) expect(text).not.toContain("192.168.4.40");
  });

  test("corpus: every string main's frozen pipeline hides is absent from the new output", () => {
    // Every earlier round's cases plus this round's. For each input, the
    // words and addresses main 85304a79 (frozen copy, its final phaseError
    // secrets pass included) did not show must not show now. Explicit lists
    // name what each case is about; they must be hidden by main too.
    const corpus: readonly (readonly [string, readonly string[]])[] = [
      // Round 5.
      ["see '/home/Private Client/draft 9://u:abcdefgh'@tail", ["Private", "Client", "draft"]],
      ["x_https://u:secret1@example.com/private-dir/file", ["private", "secret1"]],
      ["password=9://u:abcdefgh@hostx", ["hostx"]],
      [`host=${BEL}build-a and ssh ${BEL}host-c and on ${BEL}host-d failed`, []],
      [`ssh alice@host-c\`Bearer k7Lmk7\`Lmk7Lmk7Lmk7Lm`, ["k7Lm"]],
      ["on build-z unreachable@host-z.example.com:/srv/x", ["build", "example"]],
      ["./x/y.ts'/home/alice/p q/r.ts'tail", ["home", "alice"]],
      [`ghp_Zq9${NUL}Zq9Zq9Zq9Zq9Zq9Zq9${PRIVATE_USE}Zq9_ssh alice@node-west`, ["Zq9Zq9"]],
      [`key ab12ab12ab12ab12${NUL}ab12ab12ab12ab12ab12 end`, ["ab12ab12"]],
      [
        `a\`pi_key: ${ACCESS_KEY_ID}postg${NUL}res://dbuser:pw7tick77@host-a/private-dir/f`,
        ["private"],
      ],
      // Round 4.
      ["see `/home/alice/Private Client/draft.ts` now", ["home", "alice", "Private", "Client"]],
      ["(`/home/alice/Private Client/draft.ts`)", ["home", "alice", "Private", "Client"]],
      [`id ${ACCESS_KEY_ID}\`x`, [ACCESS_KEY_ID]],
      [`id ${ACCESS_KEY_ID}${BEL}x and ${ACCESS_KEY_ID}`, [ACCESS_KEY_ID]],
      [`listen [fe80::1%${LONG_ZONE}]:80`, ["fe80", LONG_ZONE]],
      [`listen fe80::1%${LONG_ZONE} now`, ["fe80", LONG_ZONE]],
      [
        `id ${ACCESS_KEY_ID.slice(0, 10)}'/tmp/${ACCESS_KEY_ID.slice(10, 14)}'${ACCESS_KEY_ID.slice(14)} x`,
        ["tmp"],
      ],
      [
        `auth x-${["eyJ" + "a1".repeat(6), "eyJ" + "b2".repeat(8), "c3".repeat(8)].join(".")}`,
        ["eyJ"],
      ],
      ["a`10.0.0.12 and 10.0.0.12`a", ["10.0.0.12"]],
      [`a${BEL}10.0.0.12${BEL}5 and 10.0.0.12${PRIVATE_USE}b`, ["10.0.0.12"]],
      [`x${BEL}/home/alice/q.ts and x\`/srv/data/r.ts`, ["home", "alice", "srv", "data"]],
      ["x`host=build-a and x`ssh alice@host-c", ["build", "alice"]],
      [`ip fe80::1%eth0${BEL}C:\\Users\\bob\\x.txt`, ["Users", "bob", "fe80"]],
      [`=host-a:${PRIVATE_USE}::1`, ["host"]],
      ["mail joel@example.com and `joel@example.com`", ["example"]],
      ["open 'C:\\Users\\bob\\x.txt' failed", ["Users", "bob"]],
      ["fetch https://host-b.example.org/a?b=c` failed", ["example"]],
      ["on host-d failed; host-a.example.net:/srv/x", ["example", "srv"]],
      [`connect 10.0.0.12${BEL}:5432 via [2001:db8::7]${BEL}`, ["10.0.0.12", "2001"]],
      [`ip fe80::1%eth0${BEL}C:\\Users\\bob\\x.txt`, ["Users", "bob"]],
      // Round 3.
      ...["`", PRIVATE_USE, String.fromCharCode(0xe001), ZWSP].flatMap(
        (j) =>
          [
            [`mail joel${j}@example.com bounced`, []],
            [`mail joel@exa${j}mple.com bounced`, []],
            [`connect 10.0${j}.0.12 refused`, []],
            [`connect 10.0.0${j}.12:5432 refused`, []],
          ] as const,
      ),
      ["connect 10.'/a/0'.0.12 refused", []],
      ["mail joel'/a/x'@example.com", ["example"]],
      ["see `/home/alice/x/y.ts` for details", ["home", "alice"]],
      // Round 2.
      [`connect 10.0.${BEL}0.12:5432 refused`, []],
      [`mail joel@exa${BEL}mple.com bounced`, []],
      [`open /home/alice/joel@exa${BEL}mple.com-${BEL}1.log`, ["home", "alice"]],
      ["see /home/alice/c/wiki.ts:42!).", ["home", "alice"]],
      ["tail /var/log/host-a.example.net.log failed", ["var"]],
      // Round 1.
      [`open failed: /home/alice/secret/joel@example.com-${FAKE_GITHUB_TOKEN}.log`, ["secret"]],
      ["rotate failed: /var/log/hosts/10.0.0.7.log", ["hosts"]],
      [`${"w".repeat(1_388)}=joel@example.com;end`, ["example"]],
      [`${"w".repeat(1_394)}=10.20.30.40;end`, []],
      [`${"w".repeat(1_395)} ssh host-a end`, []],
      ["at /home/alice/Code/joelclaw-wiki/src/cli/wiki.ts:42", ["alice", "joelclaw"]],
      ["open 'C:\\Users\\joel\\x.txt' failed", ["Users", "joel"]],
      ["see ~/Code/x/y.md, then ./a/b.ts and ../c/d.ts.", ["Code"]],
      ['"/srv/with space/file.txt" missing', ["srv", "with", "space"]],
      ["listen [fe80::1%eth0]:80 and ::1 and 2001:db8::7", ["fe80", "eth0", "2001"]],
      ["host=host-a hostname: host-b ssh alice@host-c", ["alice"]],
      ["on host-d failed; on host-e unreachable", []],
      ["host-a.example.net:/srv/x and 10.0.0.1:/var/y", ["example", "srv", "10.0.0.1", "var"]],
    ];
    for (const [line, named] of corpus) {
      const main = seen(mainRedactStream(line)).replace(LABELS, " ");
      const now = seen(redactFull(line)).replace(LABELS, " ");
      const words = new Set(
        [...seen(line).matchAll(/[A-Za-z0-9]{3,}|\d{1,3}(?:\.\d{1,3}){3}/gu)].map((m) => m[0]),
      );
      for (const value of named) {
        expect({ line, value, main: main.includes(value) }).toEqual({ line, value, main: false });
      }
      for (const value of [...words, ...named].filter((word) => !main.includes(word))) {
        expect({ line, value, now: now.includes(value) }).toEqual({ line, value, now: false });
      }
    }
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
    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const notifyJoel = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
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
    return { commands, steps, notifyJoel, outcome };
  }

  test("an edition failure skips the static build and its composed error reaches Joel's receipt", async () => {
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
    expect(run.notifyJoel).toHaveBeenCalledTimes(1);
    expect(run.notifyJoel.mock.calls[0]?.[0].message).toContain(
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
    expect(run.notifyJoel).not.toHaveBeenCalled();
  });

  test("a static failure's composed error reaches Joel's receipt", async () => {
    const run = await runHandler({
      edition: () => ({
        stdout: JSON.stringify({ state: "built", editionId: "fixture-edition" }),
        stderr: "",
      }),
      static: () => execRejection({ code: 1, stderr: "search-index: duplicate id foo" }),
    });
    expect(run.commands).toEqual([EDITION_ARGS, ["run", "build"]]);
    expect(run.outcome.ok).toBe(false);
    expect(run.notifyJoel.mock.calls[0]?.[0].message).toContain(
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

  test("failures go to Joel and the morning receipt goes to Rat King", async () => {
    const handler = (wikiEditionBuild as unknown as { fn: (ctx: unknown) => Promise<unknown> }).fn;
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(notification, "notifyAgent").mockResolvedValue(undefined);
    const notifyJoel = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    for (const failure of [true, false]) {
      const build = failure
        ? buildEditionFailure({
            stdout: JSON.stringify({
              state: "failed",
              error: "fixture error",
              sourceRuns: [{ kind: "mail", status: "blocked" }],
            }),
          })
        : parseEditionBuild(
            JSON.stringify({
              state: "built",
              editionId: "fixture-edition",
              sourceRuns: [{ kind: "mail", status: "blocked" }],
            }),
          );
      const sends: Array<[string, unknown]> = [];
      const steps: string[] = [];
      const ctx = {
        step: {
          run: async (id: string, fn: () => Promise<unknown>) => {
            steps.push(id);
            if (id === "build-edition" || id === "build-static") return build;
            if (id === "compose-morning-receipt") return "fixture morning receipt";
            return fn();
          },
          sendEvent: async (id: string, payload: unknown) => {
            sends.push([id, payload]);
          },
        },
      };
      if (failure) await expect(handler(ctx)).rejects.toThrow("failed: fixture error");
      else await expect(handler(ctx)).resolves.toMatchObject({ status: "blocked" });
      // A failed edition copies no source runs, so its receipt counts none.
      expect(notifyJoel).toHaveBeenLastCalledWith({
        kind: "needs_joel",
        source: "wiki-edition-build",
        message: expect.stringContaining(`blocked source runs: ${failure ? 0 : 1}`),
      });
      if (failure) {
        const message = notifyJoel.mock.calls.at(-1)?.[0].message ?? "";
        expect(message).toContain("failed: build-edition: failed: fixture error");
        expect(message).not.toContain("mail");
      }
      expect(steps).toContain("notify-wiki-edition-build-receipt");
      if (failure) {
        expect(sends).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
        expect(emit).toHaveBeenLastCalledWith(
          expect.objectContaining({
            error: "build-edition: failed: fixture error",
            metadata: expect.objectContaining({
              buildState: "failed",
              failedSourceRunKinds: [],
            }),
          }),
        );
      } else {
        expect(sends.map(([id]) => id)).toEqual(["wiki-edition-built"]);
        expect(steps).toContain("notify-morning-receipt");
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenLastCalledWith({
          to: "switchboard/ea",
          source: "wiki-edition-build",
          summary: "Wiki edition built",
          message: "fixture morning receipt",
        });
        notify.mockClear();
      }
      const uncertain = new notification.NotifyAgentUncertainError("uncertain", 3);
      (failure ? notifyJoel : notify).mockRejectedValueOnce(uncertain);
      await expect(handler(ctx)).rejects.toBe(uncertain);
    }
  });

  test("static failure details reach build telemetry and the Joel notice", async () => {
    const handler = (wikiEditionBuild as unknown as { fn: (ctx: unknown) => Promise<unknown> }).fn;
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const notify = spyOn(joel, "notifyJoel").mockResolvedValue(undefined);
    const build = parseEditionBuild(
      JSON.stringify({ state: "built", editionId: "fixture-edition" }),
    );
    const failure = buildStaticFailure(
      Object.assign(new Error("Static build failed"), { stderr: "vite adapter fixture error" }),
    );
    await expect(
      handler({
        step: {
          run: async (id: string, fn: () => Promise<unknown>) => {
            if (id === "build-edition") return build;
            if (id === "build-static") return failure;
            return fn();
          },
          sendEvent: () => {
            throw new Error("unexpected morning send");
          },
        },
      }),
    ).rejects.toThrow("vite adapter fixture error");
    expect(emit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: expect.stringContaining("vite adapter fixture error"),
        metadata: expect.objectContaining({
          staticError: expect.stringContaining("vite adapter fixture error"),
        }),
      }),
    );
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: expect.stringContaining("vite adapter fixture error") }),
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
