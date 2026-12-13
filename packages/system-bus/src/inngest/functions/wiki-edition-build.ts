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
const FIELD_MAX_CHARS = 80;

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
  return editionFromJson(JSON.parse(stdout) as unknown);
}

/** The success parser. Failure paths never call it: it reads sourceRuns. */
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

// The patterns below are redactJoelMessage's (lib/notify-joel.ts), in its
// order, run over a whole line in one pass. redactJoelMessage itself keeps only
// the first 1,500 characters of its input, and feeding it pieces of a long line
// lets a cut split an address or a path, or separate `ssh` from its host. Every
// rule that could start mid-run is anchored with a lookbehind so a long run
// (a 1 MB hex blob) costs linear time; what each rule matches is unchanged.
// A parity test pins this pass to redactJoelMessage on short lines.
const URL_ADDRESS = /https?:\/\/[^\s<>"'`]+/giu;
const QUOTED_PATH = /(["'`])((?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\n]*?)\1/giu;
const BARE_PATH = /(?<![\w/])(?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\s<>"'`]+/giu;
// Not in redactJoelMessage, which keeps the local part (`joel@[host]`).
const EMAIL = /(?<![\w.+-])[\w.+-]+@(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}\b/giu;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu;
const IPV6_CANDIDATE = /\[?(?<![\da-f:])[\da-f]*:[\da-f:]+(?:%[\w.-]+)?\]?/giu;
const HOST = /(?<![\w/.-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}\b/giu;
const HOST_KEYWORD = /\b(host(?:name)?[=: ]+|ssh\s+)(?:[\w.-]+@)?[\w.-]+/giu;
const HOST_FAILED = /\bon\s+[\w.-]+\s+(failed|unreachable|refused)\b/giu;
const HOST_BEFORE_PATH = /(?<![\w.-])[\w.-]+:(?=\uE002)/gu;
const TRAILING_PUNCTUATION = ".,;:!?)]";
// Basename markers: private-use code points. Every private-use character is
// removed from the input before any rule runs (JOINERS), so only ours remain.
const MARK_OPEN = "\uE002";
const MARK_CLOSE = "\uE003";
const MARKED = /\uE002(\d+)\uE003/gu;
// Characters that can sit inside a value and hide it from the rules: control
// (Cc) and format (Cf: zero-width space, BOM, soft hyphen) characters,
// private-use code points (our markers and redactJoelMessage's U+E000/E001),
// and backticks. Newlines and tabs are kept by the replacer.
const JOINERS = /[`\p{Cc}\p{Cf}\p{Co}]/gu;

/**
 * IPv6 test without importing node:net: redactJoelMessage turns a lone IP
 * candidate into exactly "[address]" (its isIP check) and leaves anything
 * else alone. No IPv6 address, zone and brackets included, runs past 100
 * characters, so a long hex-and-colon run is never handed over.
 */
function isIpCandidate(candidate: string): boolean {
  if (candidate.length > 100) return false;
  return redactJoelMessage(candidate.replace(/^\[|\]$/gu, "")) === "[address]";
}

/** Emails and IP addresses: the rules that are safe on a file name too. */
function redactAddresses(text: string): string {
  return text
    .replace(EMAIL, "[email]")
    .replace(IPV4, "[address]")
    .replace(IPV6_CANDIDATE, (candidate) => (isIpCandidate(candidate) ? "[address]" : candidate));
}

/**
 * A kept basename gets secrets, emails and addresses redacted before it goes
 * back in. The host rule is skipped here, as in redactJoelMessage: it would
 * turn every `wiki.ts` into `[host]`.
 */
function redactBasename(basename: string): string {
  return redactAddresses(redactSecrets(basename));
}

/**
 * One whole line: URLs and paths to basenames, then addresses and hosts.
 * Nothing is stripped afterwards. Restoring a basename is the one late join,
 * so the email and IP rules run once more over the finished line: a quoted
 * path cannot rebuild `10.0.0.12` around itself.
 */
function redactLine(line: string): string {
  const basenames: string[] = [];
  const mark = (path: string): string => {
    // One right-to-left trim: the same run as /[.,;:!?)\]]+$/u, without that
    // pattern rescanning a long `!!!…!x` run from every `!`.
    let end = path.length;
    while (end > 0 && TRAILING_PUNCTUATION.includes(path[end - 1] ?? "")) end -= 1;
    const punctuation = path.slice(end);
    const parts = path.slice(0, end).split(/[\\/]/u).filter(Boolean);
    basenames.push(parts.at(-1) ?? "[path]");
    return `${MARK_OPEN}${basenames.length - 1}${MARK_CLOSE}${punctuation}`;
  };
  const restored = redactAddresses(
    line
      .replace(URL_ADDRESS, "[address]")
      .replace(QUOTED_PATH, (_, _quote: string, path: string) => mark(path))
      .replace(BARE_PATH, mark),
  )
    .replace(HOST, "[host]")
    .replace(HOST_KEYWORD, "$1[host]")
    .replace(HOST_FAILED, "on [host] $1")
    .replace(HOST_BEFORE_PATH, "[host]:")
    .replace(MARKED, (_, index: string) => redactBasename(basenames[Number(index)] ?? "[path]"));
  return redactAddresses(restored);
}

/**
 * Joiners go first, before secrets and every rule: removed afterwards, a BEL,
 * backtick or marker inside `10.0.0.12` would hide the address from every
 * rule and then rejoin it. Removed here, the rules see the joined value.
 */
function dropJoiners(text: string): string {
  return text.replace(JOINERS, (char) => (char === "\n" || char === "\t" ? char : ""));
}

/**
 * Full redaction of a whole text: secrets over everything, then paths, hosts
 * and addresses line by line (none of those patterns span a newline), each
 * line whole. Run once per raw input; a second pass would turn kept basenames
 * like `wiki.ts` into `[host]`.
 */
function redactFull(text: string): string {
  return redactSecrets(dropJoiners(text)).split("\n").map(redactLine).join("\n");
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
 * The CLI's failure JSON. Only an allowlist of top-level fields is read
 * (state, error, editionId, phase), straight from the JSON and before any
 * other parsing: the success parser is never run on a failure, so sourceRuns
 * and their kinds are never even read.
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
  const state = json?.state;
  if (json !== null && typeof state === "string") {
    if (state === "exists") return editionFromJson(json);
    // The CLI's own failure JSON ({ state, error }) is the real error.
    return failedEditionResult(json, { stderr, exit });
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

// Tests swap this to drive real rejection shapes through the handler.
let execFileImpl: ExecFileFn = execFile;

function setExecFileForTest(exec?: ExecFileFn): void {
  execFileImpl = exec ?? execFile;
}

/**
 * Exit 0. stdout counts only when the whole stream is one JSON object; any
 * other stdout is a failure whose text is the redacted stderr tail alone.
 */
function buildEditionExited(stdout: string, stderr: string): BuildStepResult {
  const json = wholeStdoutObject(stdout);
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
}

// Elapsed time comes from the monotonic clock: a wall-clock step during a run
// must not turn a signal kill into a timeout, or the reverse.
const monotonicNow = (): number => performance.now();

async function runBuildEdition(
  exec: ExecFileFn = execFileImpl,
  clock: () => number = monotonicNow,
): Promise<BuildStepResult> {
  const started = clock();
  let output: { stdout: string; stderr: string };
  try {
    output = await exec(
      "bun",
      ["run", "src/cli/wiki.ts", "edition", "build", "--gmail", "--json"],
      { cwd: WIKI_CWD, timeout: COMMAND_TIMEOUT_MS },
    );
  } catch (error) {
    return buildEditionFailure(error, COMMAND_TIMEOUT_MS, clock() - started);
  }
  return buildEditionExited(output.stdout, output.stderr);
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

export const __wikiEditionBuildTestUtils = {
  parseEditionBuild,
  redactFull,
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
