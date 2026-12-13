import { execFile as execFileCallback } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { notifyAgent } from "../../lib/notify-agent";
import { notifyJoel, redactJoelMessage } from "../../lib/notify-joel";
import { emitOtelEvent } from "../../observability/emit";
import { inngest } from "../client";
import { redactSecrets } from "./observation-secrets";

const execFile = promisify(execFileCallback);

type ExecFileFn = (
  file: string,
  args: string[],
  options: { cwd: string; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

// A failed phase must carry the child's own words (CLI JSON error, failing
// build stage), not just "Command failed: …". Bounded so step output, OTEL and
// Joel's receipt stay small.
const OUTPUT_TAIL_CHARS = 1_500;
const PHASE_ERROR_MAX_CHARS = 2_000;

const WIKI_CWD =
  process.env.JOELCLAW_WIKI_CWD ?? join(homedir(), "Code", "joelhooks", "joelclaw-wiki");
const COMMAND_TIMEOUT_MS = 600_000;
// The static site build prerenders every Brain page and outgrew 10 minutes in
// November 2026, so the edition JSON was saved while the served site went stale.
const SITE_BUILD_TIMEOUT_MS = 1_800_000;

type JsonRecord = Record<string, unknown>;

type SourceRun = {
  status?: string;
  [key: string]: unknown;
};

type BuildEditionSuccess = {
  ok: true;
  result: JsonRecord;
  state: unknown;
  editionId: string | null;
  written: unknown;
  loopCount: unknown;
  observationCount: unknown;
  sourceRuns: SourceRun[];
};

type BuildStepResult =
  | BuildEditionSuccess
  | {
      ok: false;
      phase: "build-edition" | "build-static";
      error: string;
      state?: string;
      sourceRuns?: SourceRun[];
    };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSourceRuns(value: unknown): SourceRun[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((entry) => ({ ...entry }));
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function pickField(result: JsonRecord, state: unknown, key: string): unknown {
  if (result[key] !== undefined) return result[key];
  if (isRecord(state)) return state[key];
  return undefined;
}

function parseEditionBuild(stdout: string): BuildEditionSuccess {
  const parsed = JSON.parse(stdout) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("wiki edition build returned non-object JSON");
  }

  const state = parsed.state ?? parsed;
  const sourceRuns = asSourceRuns(pickField(parsed, state, "sourceRuns"));

  return {
    ok: true,
    result: parsed,
    state,
    editionId:
      stringValue(pickField(parsed, state, "editionId")) ??
      stringValue(pickField(parsed, state, "id")),
    written: pickField(parsed, state, "written"),
    loopCount: pickField(parsed, state, "loopCount"),
    observationCount: pickField(parsed, state, "observationCount"),
    sourceRuns,
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof SyntaxError) return "wiki edition build returned invalid JSON";
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return "unknown error";
}

function stringField(error: unknown, key: string): string {
  return isRecord(error) && typeof error[key] === "string" ? error[key] : "";
}

/** How the child ended: exit code, signal, timeout with its limit, or a spawn error code. */
function exitDetail(error: unknown, timeoutMs: number): string {
  if (!isRecord(error)) return "";
  const { code, signal, killed } = error;
  if (typeof code === "string" && code.length > 0) return `error ${code}`;
  if (killed === true && typeof signal === "string") {
    return `timeout after ${Math.round(timeoutMs / 1000)}s (${timeoutMs}ms, ${signal})`;
  }
  if (typeof signal === "string" && signal.length > 0) return `signal ${signal}`;
  if (typeof code === "number") return `exit ${code}`;
  return "";
}

/**
 * Tail of one output stream. Secrets are stripped from the WHOLE stream before
 * slicing, so a cut can never leave half a token behind. The composed phase
 * error is redacted again as a whole in `phaseError`.
 */
function outputTail(text: string, maxChars: number): string {
  const cleaned = redactSecrets(text).trim();
  if (cleaned.length === 0 || maxChars <= 0) return "";
  let tail = cleaned.slice(-maxChars);
  if (tail.length < cleaned.length) {
    // Drop a partial first line when one is close, so no path is cut mid-segment.
    const newline = tail.indexOf("\n");
    if (newline >= 0 && newline < 200) tail = tail.slice(newline + 1);
  }
  return tail.trim();
}

/**
 * Redact a complete string once: secrets over the whole text, then paths,
 * hosts and addresses line by line. redactJoelMessage caps its input at 1,500
 * characters from the front, so it runs per line to keep the end of a tail
 * (where the failure is) instead of dropping it. None of its patterns span a
 * newline, so per-line is the same redaction.
 */
function redactComposed(text: string): string {
  return redactSecrets(text)
    .split("\n")
    .map((line) => redactJoelMessage(line))
    .join("\n");
}

/**
 * The single place a phase error is built: detail first (exit, signal,
 * timeout) so the cap can never cut it, all parts joined, the whole string
 * redacted, then capped.
 */
function phaseError(exit: string, ...parts: string[]): string {
  const composed = [exit, ...parts].filter((part) => part.trim().length > 0).join(": ");
  const redacted = redactComposed(composed);
  return redacted.length > PHASE_ERROR_MAX_CHARS
    ? redacted.slice(0, PHASE_ERROR_MAX_CHARS)
    : redacted;
}

function isScalar(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

/**
 * The stdout fallback when the CLI's JSON has no usable error. The JSON's
 * sourceRuns and nested objects can carry observation content (private mail),
 * so only top-level scalar fields are kept, re-serialised, then tailed.
 */
function jsonStdoutTail(result: JsonRecord): string {
  const scalars = Object.fromEntries(
    Object.entries(result).filter(([key, value]) => key !== "sourceRuns" && isScalar(value)),
  );
  const keys = Object.keys(scalars).filter((key) => key !== "state" && key !== "error");
  return keys.length > 0 ? outputTail(JSON.stringify(scalars), OUTPUT_TAIL_CHARS) : "";
}

function failedEditionResult(
  parsed: BuildEditionSuccess,
  streams: { stderr?: string; exit?: string } = {},
): BuildStepResult {
  const rawState = typeof parsed.state === "string" ? parsed.state : "unknown";
  const reason =
    stringValue(parsed.result.error) ??
    (outputTail(streams.stderr ?? "", OUTPUT_TAIL_CHARS) ||
      jsonStdoutTail(parsed.result) ||
      "no error text");
  return {
    ok: false,
    phase: "build-edition",
    // state reaches OTEL metadata too, so it is redacted like the error.
    state: redactComposed(rawState).slice(0, 200),
    error: phaseError(streams.exit ?? "", rawState, reason),
    sourceRuns: parsed.sourceRuns
      .filter((run) => run.status === "failed" || run.status === "blocked")
      .map((run) => ({ status: run.status, kind: stringValue(run.kind) ?? "unknown" })),
  };
}

function buildEditionFailure(
  error: unknown,
  timeoutMs: number = COMMAND_TIMEOUT_MS,
): BuildStepResult {
  const stdout = stringField(error, "stdout");
  const stderr = stringField(error, "stderr");
  const exit = exitDetail(error, timeoutMs);
  if (stdout.trim().length > 0) {
    try {
      const parsed = parseEditionBuild(stdout);
      if (parsed.state === "exists") return parsed;
      // The CLI's own failure JSON ({ state, error }) is the real error.
      if (typeof parsed.result.state === "string") {
        return failedEditionResult(parsed, { stderr, exit });
      }
    } catch {
      // Not the CLI's JSON; fall through to the stream tails. Invalid stdout is
      // never a successful build.
    }
  }
  const tail =
    outputTail(stderr, OUTPUT_TAIL_CHARS) ||
    outputTail(stdout, OUTPUT_TAIL_CHARS) ||
    errorMessage(error);
  return { ok: false, phase: "build-edition", error: phaseError(exit, tail) };
}

function buildStaticFailure(
  error: unknown,
  timeoutMs: number = SITE_BUILD_TIMEOUT_MS,
): BuildStepResult {
  // The failing stage (vite, graph, search index, system check) prints to
  // either stream, so keep both tails inside one 1,500-character budget.
  const stderr = redactSecrets(stringField(error, "stderr")).trim();
  const stdout = redactSecrets(stringField(error, "stdout")).trim();
  // Budgets come from secret-redacted lengths; phaseError redacts the result again.
  const half = OUTPUT_TAIL_CHARS / 2;
  const stderrBudget = Math.min(stderr.length, Math.max(half, OUTPUT_TAIL_CHARS - stdout.length));
  const stdoutBudget = OUTPUT_TAIL_CHARS - stderrBudget;
  const stderrTail = outputTail(stderr, stderrBudget);
  const stdoutTail = outputTail(stdout, stdoutBudget);
  const exit = exitDetail(error, timeoutMs);
  const streams = [
    stderrTail && `stderr:\n${stderrTail}`,
    stdoutTail && `stdout:\n${stdoutTail}`,
  ].filter(Boolean);
  const reason = streams.length > 0 ? streams.join("\n") : errorMessage(error).slice(0, 300);
  return { ok: false, phase: "build-static", error: phaseError(exit, reason) };
}

async function runBuildEdition(exec: ExecFileFn = execFile): Promise<BuildStepResult> {
  try {
    const { stdout, stderr } = await exec(
      "bun",
      ["run", "src/cli/wiki.ts", "edition", "build", "--gmail", "--json"],
      { cwd: WIKI_CWD, timeout: COMMAND_TIMEOUT_MS },
    );
    const parsed = parseEditionBuild(stdout);
    // the machine can terminate in failed/cancelled WITHOUT the process
    // crashing — a parseable JSON payload is not success; the state is.
    if (parsed.state === "failed" || parsed.state === "cancelled") {
      return failedEditionResult(parsed, { stderr });
    }
    return parsed;
  } catch (error) {
    return buildEditionFailure(error, COMMAND_TIMEOUT_MS);
  }
}

async function runBuildStatic(
  built: BuildStepResult,
  exec: ExecFileFn = execFile,
): Promise<BuildStepResult> {
  try {
    await exec("bun", ["run", "build"], { cwd: WIKI_CWD, timeout: SITE_BUILD_TIMEOUT_MS });
    return built;
  } catch (error) {
    return buildStaticFailure(error, SITE_BUILD_TIMEOUT_MS);
  }
}

function blockedSourceRuns(sourceRuns: SourceRun[]): SourceRun[] {
  return sourceRuns.filter((entry) => entry.status === "blocked");
}

function buildNotification(input: {
  buildEdition: BuildStepResult;
  buildStatic?: BuildStepResult;
  blockedCount: number;
}): string {
  const failures = [input.buildEdition, input.buildStatic]
    .filter((result): result is Extract<BuildStepResult, { ok: false }> => result?.ok === false)
    .map((result) => `${result.phase}: ${result.error}`);
  const failedRuns = (input.buildEdition.sourceRuns ?? []).filter(
    (run) => run.status === "failed" || run.status === "blocked",
  );
  const sourceKinds = failedRuns.map((run) => `${run.status}: ${String(run.kind)}`);

  return [
    "wiki edition build receipt",
    failures.length > 0 ? `failed: ${failures.join(", ")}` : "build: ok",
    input.blockedCount > 0
      ? `blocked source runs: ${input.blockedCount}`
      : "blocked source runs: 0",
    ...(sourceKinds.length > 0 ? [`source run kinds: ${sourceKinds.join(", ")}`] : []),
  ].join("\n");
}

export const __wikiEditionBuildTestUtils = {
  parseEditionBuild,
  blockedSourceRuns,
  buildNotification,
  buildEditionFailure,
  buildStaticFailure,
  runBuildEdition,
  runBuildStatic,
  limits: { COMMAND_TIMEOUT_MS, SITE_BUILD_TIMEOUT_MS, PHASE_ERROR_MAX_CHARS, WIKI_CWD },
};

export const wikiEditionBuild = inngest.createFunction(
  {
    id: "wiki-edition-build",
    name: "Wiki Edition Build",
    retries: 1,
    concurrency: { limit: 1 },
  },
  [{ cron: "TZ=America/Los_Angeles 0 6 * * *" }, { event: "wiki/edition.build.requested" }],
  async ({ step }) => {
    const buildEdition = await step.run(
      "build-edition",
      (): Promise<BuildStepResult> => runBuildEdition(),
    );

    const buildStatic = buildEdition.ok
      ? await step.run("build-static", (): Promise<BuildStepResult> => runBuildStatic(buildEdition))
      : undefined;

    const sourceRuns = buildEdition.sourceRuns ?? [];
    const blockedRuns = blockedSourceRuns(sourceRuns);
    const failed = !buildEdition.ok || buildStatic?.ok === false;

    await step.run("emit-wiki-edition-build-otel", async () => {
      await emitOtelEvent({
        level: failed || blockedRuns.length > 0 ? "warn" : "info",
        source: "worker",
        component: "wiki-edition-build",
        action: "wiki.edition.build",
        success: !failed,
        error: failed
          ? [buildEdition, buildStatic]
              .filter(
                (result): result is Extract<BuildStepResult, { ok: false }> => result?.ok === false,
              )
              .map((result) => `${result.phase}: ${result.error}`)
              .join("; ")
          : undefined,
        metadata: {
          editionId: buildEdition.ok ? buildEdition.editionId : null,
          buildState: typeof buildEdition.state === "string" ? buildEdition.state : undefined,
          failedSourceRunKinds: sourceRuns
            .filter((run) => run.status === "failed" || run.status === "blocked")
            .map((run) => ({ status: run.status, kind: stringValue(run.kind) ?? "unknown" })),
          staticError: buildStatic?.ok === false ? buildStatic.error : undefined,
          blockedSourceRunCount: blockedRuns.length,
          sourceRunCount: sourceRuns.length,
          staticBuilt: buildStatic?.ok === true,
        },
      });
    });

    if (buildEdition.ok && buildStatic?.ok === true) {
      await step.sendEvent("wiki-edition-built", {
        name: "wiki/edition.built",
        data: {
          editionId: buildEdition.editionId,
          state: buildEdition.state,
          written: buildEdition.written,
          loopCount: buildEdition.loopCount,
          observationCount: buildEdition.observationCount,
          sourceRuns: buildEdition.sourceRuns,
        },
      });

      // the bugle IS the Daily SHITRAT: deliver the morning receipt — lead
      // headline + loop counts + the tailnet-only URL — on every good build
      const receipt = await step.run("compose-morning-receipt", async () => {
        try {
          const raw = await readFile(
            `${WIKI_CWD}/data/editions/${buildEdition.editionId}.json`,
            "utf8",
          );
          const edition = JSON.parse(raw) as {
            lead?: { headline?: string };
            loops?: { needsJoel?: boolean }[];
          };
          const headline = edition.lead?.headline ?? "(no lead)";
          const loops = edition.loops ?? [];
          const needsJoel = loops.filter((l) => l.needsJoel === true).length;
          return `🗞 ${buildEdition.editionId} — ${headline}\n${loops.length} open loops · ${needsJoel} need you · https://brain.joelclaw.com`;
        } catch {
          return `🗞 ${buildEdition.editionId} — edition built · https://brain.joelclaw.com`;
        }
      });
      await step.run("notify-morning-receipt", () =>
        notifyAgent({
          to: "switchboard/ea",
          source: "wiki-edition-build",
          summary: "Wiki edition built",
          message: receipt,
        }),
      );
    }

    if (failed || blockedRuns.length > 0) {
      await step.run("notify-wiki-edition-build-receipt", () =>
        notifyJoel({
          kind: "needs_joel",
          source: "wiki-edition-build",
          message: buildNotification({
            buildEdition,
            buildStatic,
            blockedCount: blockedRuns.length,
          }),
        }),
      );
    }

    if (!buildEdition.ok) throw new Error(buildEdition.error);
    if (buildStatic?.ok === false) throw new Error(buildStatic.error);

    return {
      status: blockedRuns.length > 0 ? "blocked" : "built",
      editionId: buildEdition.editionId,
      blockedSourceRunCount: blockedRuns.length,
      sourceRunCount: sourceRuns.length,
    };
  },
);
