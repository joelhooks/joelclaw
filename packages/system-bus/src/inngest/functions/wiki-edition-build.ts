import { execFile as execFileCallback } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { notifyAgent } from "../../lib/notify-agent";
import { redactJoelMessage } from "../../lib/notify-joel";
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
const FIELD_MAX_CHARS = 80;

const WIKI_CWD =
  process.env.JOELCLAW_WIKI_CWD ?? join(homedir(), "Code", "joelhooks", "joelclaw-wiki");
// Longer than the wiki CLI's own 20-minute limit, so the CLI reports its real
// error instead of being killed. Two extraction attempts can take 800 s.
const COMMAND_TIMEOUT_MS = 1_320_000;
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
  return editionFromJson(JSON.parse(stdout) as unknown);
}

function editionFromJson(parsed: unknown): BuildEditionSuccess {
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
function exitDetail(error: unknown, timeoutMs: number, elapsedMs?: number): string {
  if (!isRecord(error)) return "";
  const { code, signal, killed } = error;
  if (typeof code === "string" && code.length > 0) return `error ${code}`;
  if (typeof signal === "string" && signal.length > 0) {
    // `killed` only says Node sent the signal. It is a timeout only when the
    // run lasted at least our own limit (Node's timer never fires early);
    // otherwise a signal kill.
    const timedOut = killed === true && elapsedMs !== undefined && elapsedMs >= timeoutMs;
    return timedOut
      ? `timeout after ${Math.round(timeoutMs / 1000)}s (${timeoutMs}ms, ${signal})`
      : `signal ${signal}`;
  }
  if (typeof code === "number") return `exit ${code}`;
  return "";
}

// redactJoelMessage keeps only the first 1,500 characters of its input, so
// lines are fed to it in pieces below that limit and nothing is silently cut.
const REDACT_PIECE_CHARS = 1_400;

/** One line through redactJoelMessage, split at whitespace or `/` when long. */
function redactLine(line: string): string {
  if (line.length <= REDACT_PIECE_CHARS) return redactJoelMessage(line);
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > REDACT_PIECE_CHARS) {
    const window = rest.slice(0, REDACT_PIECE_CHARS);
    const space = window.search(/\s(?=\S*$)/u);
    // Prefer whitespace; else cut before a `/` so the next piece starts as a path.
    let cut = space > 0 ? space + 1 : window.lastIndexOf("/");
    if (cut <= 0) cut = REDACT_PIECE_CHARS;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces.map((piece) => redactJoelMessage(piece)).join("");
}

/**
 * Full redaction of a whole text: secrets over everything, then paths, hosts
 * and addresses line by line (none of those patterns span a newline). Run once
 * per raw input; running redactJoelMessage twice would turn kept basenames
 * like `wiki.ts` into `[host]`.
 */
function redactFull(text: string): string {
  return redactSecrets(text).split("\n").map(redactLine).join("\n");
}

/** Tail of an already redacted text, dropping a partial first line when one is close. */
function tailOf(redacted: string, maxChars: number): string {
  const cleaned = redacted.trim();
  if (cleaned.length === 0 || maxChars <= 0) return "";
  let tail = cleaned.slice(-maxChars);
  if (tail.length < cleaned.length) {
    const newline = tail.indexOf("\n");
    if (newline >= 0 && newline < 200) tail = tail.slice(newline + 1);
  }
  return tail.trim();
}

/** Redact the WHOLE stream first, then slice, so no cut can split a token or path. */
function outputTail(text: string, maxChars: number): string {
  return tailOf(redactFull(text), maxChars);
}

/**
 * The single place a phase error is built: detail first (exit, signal,
 * timeout) so the cap can never cut it. Every part arrives already fully
 * redacted; the joined string gets one more secrets pass (idempotent), then
 * the cap.
 */
function phaseError(exit: string, ...redactedParts: string[]): string {
  const composed = redactSecrets(
    [exit, ...redactedParts].filter((part) => part.trim().length > 0).join(": "),
  );
  return composed.length > PHASE_ERROR_MAX_CHARS
    ? composed.slice(0, PHASE_ERROR_MAX_CHARS)
    : composed;
}

/**
 * The CLI with `--json` prints only its JSON object on stdout. Edition stdout
 * is read only when the WHOLE trimmed stream is exactly one JSON object; any
 * other stdout (a preamble, mixed lines, an array, truncated) is ignored
 * entirely, because guessing at mixed output can surface edition source data.
 */
function wholeStdoutObject(stdout: string): JsonRecord | null {
  try {
    const value = JSON.parse(stdout.trim()) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Redact first, then cap, so a cut can never leave half a token. */
function cappedField(value: string): string {
  return redactFull(value).slice(0, FIELD_MAX_CHARS);
}

/**
 * The CLI's failure JSON, read straight from the raw object before any success
 * parsing. Only an allowlist of string fields is read (state, error,
 * editionId, phase). Nothing else from the JSON, sourceRuns and their kinds
 * included, is read or copied into a failed result.
 */
function failedEditionResult(
  json: JsonRecord,
  streams: { stderr?: string; exit?: string } = {},
): BuildStepResult {
  const field = (key: "error" | "editionId" | "phase") => stringValue(json[key]);
  // state, phase and editionId are capped so the CLI error keeps most of the budget.
  const state = cappedField(typeof json.state === "string" ? json.state : "unknown");
  const phase = field("phase");
  const editionId = field("editionId");
  const context = [
    phase && `phase ${cappedField(phase)}`,
    editionId && `edition ${cappedField(editionId)}`,
  ].filter(Boolean);
  const label = context.length > 0 ? `${state} (${context.join(", ")})` : state;
  const jsonError = field("error");
  const reason = jsonError
    ? redactFull(jsonError)
    : outputTail(streams.stderr ?? "", OUTPUT_TAIL_CHARS) || "no error text";
  return {
    ok: false,
    phase: "build-edition",
    // state reaches OTEL metadata too, so it is redacted like the error.
    state,
    error: phaseError(streams.exit ?? "", label, reason),
  };
}

function buildEditionFailure(
  error: unknown,
  timeoutMs: number = COMMAND_TIMEOUT_MS,
  elapsedMs?: number,
): BuildStepResult {
  const stderr = stringField(error, "stderr");
  const exit = exitDetail(error, timeoutMs, elapsedMs);
  const json = wholeStdoutObject(stringField(error, "stdout"));
  if (json !== null) {
    if (json.state === "exists") return editionFromJson(json);
    // The CLI's own failure JSON ({ state, error }) is the real error.
    if (typeof json.state === "string") return failedEditionResult(json, { stderr, exit });
  }
  // Every other case ignores stdout: the stderr tail, or nothing.
  const reason = outputTail(stderr, OUTPUT_TAIL_CHARS) || "no error text";
  return { ok: false, phase: "build-edition", error: phaseError(exit, reason) };
}

function buildStaticFailure(
  error: unknown,
  timeoutMs: number = SITE_BUILD_TIMEOUT_MS,
  elapsedMs?: number,
): BuildStepResult {
  // The failing stage (vite, graph, search index, system check) prints to
  // either stream, so keep both tails inside one 1,500-character budget.
  // Each whole stream is redacted before budgeting and slicing.
  const stderr = redactFull(stringField(error, "stderr")).trim();
  const stdout = redactFull(stringField(error, "stdout")).trim();
  const half = OUTPUT_TAIL_CHARS / 2;
  const stderrBudget = Math.min(stderr.length, Math.max(half, OUTPUT_TAIL_CHARS - stdout.length));
  const stdoutBudget = OUTPUT_TAIL_CHARS - stderrBudget;
  const stderrTail = tailOf(stderr, stderrBudget);
  const stdoutTail = tailOf(stdout, stdoutBudget);
  const exit = exitDetail(error, timeoutMs, elapsedMs);
  const streams = [
    stderrTail && `stderr:\n${stderrTail}`,
    stdoutTail && `stdout:\n${stdoutTail}`,
  ].filter(Boolean);
  const reason =
    streams.length > 0 ? streams.join("\n") : redactFull(errorMessage(error)).slice(0, 300);
  return { ok: false, phase: "build-static", error: phaseError(exit, reason) };
}

// Elapsed time for timeout-vs-signal must not move with wall-clock changes.
const monotonicNow = (): number => performance.now();

// Tests swap this to drive real rejection shapes through the handler.
let execFileImpl: ExecFileFn = execFile;

function setExecFileForTest(exec?: ExecFileFn): void {
  execFileImpl = exec ?? execFile;
}

async function runBuildEdition(
  exec: ExecFileFn = execFileImpl,
  clock: () => number = monotonicNow,
): Promise<BuildStepResult> {
  const started = clock();
  try {
    const { stdout, stderr } = await exec(
      "bun",
      ["run", "src/cli/wiki.ts", "edition", "build", "--gmail", "--json"],
      { cwd: WIKI_CWD, timeout: COMMAND_TIMEOUT_MS },
    );
    const json = wholeStdoutObject(stdout);
    // Exit 0 without the CLI's one JSON object is a failure; stdout is never used.
    if (json === null) {
      const reason = outputTail(stderr, OUTPUT_TAIL_CHARS) || "no error text";
      return {
        ok: false,
        phase: "build-edition",
        error: phaseError("", "stdout was not one JSON object", reason),
      };
    }
    // the machine can terminate in failed/cancelled WITHOUT the process
    // crashing — a parseable JSON payload is not success; the state is.
    if (json.state === "failed" || json.state === "cancelled") {
      return failedEditionResult(json, { stderr });
    }
    return editionFromJson(json);
  } catch (error) {
    return buildEditionFailure(error, COMMAND_TIMEOUT_MS, clock() - started);
  }
}

async function runBuildStatic(
  built: BuildStepResult,
  exec: ExecFileFn = execFileImpl,
  clock: () => number = monotonicNow,
): Promise<BuildStepResult> {
  const started = clock();
  try {
    await exec("bun", ["run", "build"], { cwd: WIKI_CWD, timeout: SITE_BUILD_TIMEOUT_MS });
    return built;
  } catch (error) {
    return buildStaticFailure(error, SITE_BUILD_TIMEOUT_MS, clock() - started);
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

/** A failed or blocked build is the capture-perf desk's to retry; it never needs Joel. */
const WIKI_BUILD_DESK = "capture-perf/capture-perf-desk";

function buildNoticeSummary(failed: boolean, blockedCount: number): string {
  if (failed) return "Wiki edition build failed";
  return `Wiki edition built with ${blockedCount} blocked source run${blockedCount === 1 ? "" : "s"}`;
}

type NoticeOutcome = { sent: true } | { sent: false; code: string };

/**
 * A step error reaches the handler as Inngest's StepError, which keeps only the
 * name and message; the notifyAgent code survives only inside the message.
 */
function noticeFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return (
    /^Agent notification (?:failed|delivery uncertain) \(([a-z_]+)\)/u.exec(message)?.[1] ??
    "unexpected"
  );
}

export const __wikiEditionBuildTestUtils = {
  WIKI_BUILD_DESK,
  parseEditionBuild,
  blockedSourceRuns,
  buildNotification,
  buildEditionFailure,
  buildStaticFailure,
  runBuildEdition,
  runBuildStatic,
  setExecFileForTest,
  limits: {
    COMMAND_TIMEOUT_MS,
    SITE_BUILD_TIMEOUT_MS,
    PHASE_ERROR_MAX_CHARS,
    FIELD_MAX_CHARS,
    WIKI_CWD,
  },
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

    // A definite failure (refused, lease held, spawn failed) throws out of the
    // step so Inngest retries it. An uncertain delivery is non-retriable: the
    // message may already be in the desk's mailbox, so it is not resent. If the
    // worker dies after sending but before Inngest saves the step result, the
    // step runs again and the desk can get the notice twice; that is fine for a
    // desk message. The catch sits outside the step, so a notice failure never
    // replaces the build error below. notifyAgent records failures in OTEL.
    let notice: NoticeOutcome | undefined;
    if (failed || blockedRuns.length > 0) {
      try {
        notice = await step.run(
          "notify-wiki-edition-build-receipt",
          async (): Promise<NoticeOutcome> => {
            await notifyAgent({
              to: WIKI_BUILD_DESK,
              source: "wiki-edition-build",
              summary: buildNoticeSummary(failed, blockedRuns.length),
              message: buildNotification({
                buildEdition,
                buildStatic,
                blockedCount: blockedRuns.length,
              }),
            });
            return { sent: true };
          },
        );
      } catch (error) {
        notice = { sent: false, code: noticeFailureCode(error) };
      }
    }

    if (!buildEdition.ok) throw new Error(buildEdition.error);
    if (buildStatic?.ok === false) throw new Error(buildStatic.error);

    return {
      status: blockedRuns.length > 0 ? "blocked" : "built",
      editionId: buildEdition.editionId,
      blockedSourceRunCount: blockedRuns.length,
      sourceRunCount: sourceRuns.length,
      ...(notice ? { notice } : {}),
    };
  },
);
