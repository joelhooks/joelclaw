import { closeSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { parseJsonl, type RawJsonlEntry } from "./chunking";

/**
 * Index exclusion: archive yes, index no. Some sessions must be archived but kept out of general
 * search; their cwd prefixes are configured, and their captures are stored but never indexed.
 *
 * The capture envelope carries no cwd or source path: `source_identity` is an opaque digest and intake
 * rejects `jsonl_path`. The trusted cwd is the one the harness itself writes into the transcript, in
 * the digest-verified blob: the Pi `session` header, Claude Code's per-entry `cwd`, and Codex
 * `session_meta` / `turn_context` payloads. Model and tool text sits JSON-encoded inside an entry's
 * content, so it cannot forge a top-level entry field. A later segment of the same source file
 * (`from_offset > 0`) often has no header, and its own cwd may differ after a `cd`; it is judged by
 * the head segment at offset 0 of its `source_identity` (which names one incarnation of one source
 * file), and fails closed when that head cannot be read. Storage and ordering live in
 * index-exclusion.ts; see IndexExcludeDecision for the rules.
 */

export const INDEX_EXCLUDE_ENV = "SESSION_INDEX_EXCLUDE";

export interface IndexExcludeConfig {
  /** Absolute, normalized cwd prefixes. Empty means nothing is excluded. */
  readonly prefixes: readonly string[];
  /** Entries that were not absolute paths; alarm on these, never act on them. */
  readonly ignored: readonly string[];
}

/**
 * Parse `SESSION_INDEX_EXCLUDE`: cwd prefixes separated by commas or newlines. `~` expands to the
 * home directory. Relative entries are ignored and reported, so a typo cannot widen or block indexing.
 */
export function parseIndexExclude(raw: string | undefined, home = homedir()): IndexExcludeConfig {
  const prefixes: string[] = [];
  const ignored: string[] = [];
  for (const piece of (raw ?? "").split(/[,\n]/u)) {
    const entry = piece.trim();
    if (!entry) continue;
    const expanded =
      entry === "~" ? home : entry.startsWith("~/") ? `${home}${entry.slice(1)}` : entry;
    if (!posix.isAbsolute(expanded)) {
      ignored.push(entry);
      continue;
    }
    const normalized = normalizeDir(expanded);
    if (!prefixes.includes(normalized)) prefixes.push(normalized);
  }
  return { prefixes, ignored };
}

export function indexExcludeFromEnv(
  env: Record<string, string | undefined> = process.env,
): IndexExcludeConfig {
  return parseIndexExclude(env[INDEX_EXCLUDE_ENV]);
}

function normalizeDir(path: string): string {
  const resolved = posix.resolve(path);
  return resolved.length > 1 && resolved.endsWith("/") ? resolved.slice(0, -1) : resolved;
}

/** The first cwd in `cwds` under a configured prefix, with that prefix. */
export function firstExcludedCwd(
  cwds: readonly string[],
  prefixes: readonly string[],
): { cwd: string; prefix: string } | undefined {
  for (const cwd of cwds) {
    const prefix = matchIndexExclude(cwd, prefixes);
    if (prefix) return { cwd, prefix };
  }
  return undefined;
}

/** The first configured prefix that `cwd` sits at or under, on a path boundary. */
export function matchIndexExclude(cwd: string, prefixes: readonly string[]): string | undefined {
  if (!posix.isAbsolute(cwd)) return undefined;
  const dir = normalizeDir(cwd);
  return prefixes.find((prefix) =>
    prefix === "/" ? true : dir === prefix || dir.startsWith(`${prefix}/`),
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Harness-written cwd values in parsed transcript entries, deduplicated, in order of appearance. */
export function harnessCwds(entries: readonly RawJsonlEntry[]): string[] {
  const seen = new Set<string>();
  for (const entry of entries) {
    // Pi `session` header and Claude Code entries carry a top-level cwd.
    if (typeof entry.cwd === "string" && entry.cwd) seen.add(entry.cwd);
    // Codex session_meta and turn_context carry it in the payload.
    if (entry.type === "session_meta" || entry.type === "turn_context") {
      const cwd = record(entry.payload)?.cwd;
      if (typeof cwd === "string" && cwd) seen.add(cwd);
    }
  }
  return [...seen];
}

/** How much of an indexed blob to read for its header when a later segment has none. */
export const HEAD_READ_BYTES = 1024 * 1024;

/**
 * Harness cwds from the first complete lines of a blob: empty when it has none, null when it cannot be
 * read (missing, unreadable, or no complete line in the first `limit` bytes).
 */
export function headCwds(path: string, limit = HEAD_READ_BYTES): string[] | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(limit);
    const read = readSync(fd, buffer, 0, limit, 0);
    const bytes = buffer.subarray(0, read);
    const lastNewline = read < limit ? read : bytes.lastIndexOf(10);
    if (lastNewline <= 0) return read === 0 ? [] : null;
    return harnessCwds(parseJsonl(bytes.subarray(0, lastNewline).toString("utf8")));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * How one capture was decided.
 * - `sticky`: its source already has an `index_excluded` row. Exclusion is sticky on purpose:
 *   once any segment of a source is excluded, every later segment is, whatever the prefixes say now. Lifting it means deleting those rows by hand.
 * - `cwd`: the segment's own harness cwd. Only a match is final for a later segment; a non-matching
 *   cwd decides only a head segment (offset 0, or a whole-file capture).
 * - `head`: a later segment, decided by its source's head segment (the run at offset 0).
 * - `unknown`: a later segment whose head cannot be read. With exclusion configured this fails
 *   closed: the capture is acked, recorded as `index_unknown`, and indexed or excluded once the head
 *   is known.
 */
export type IndexExcludeDecision =
  | {
      readonly decision: "excluded";
      readonly via: "sticky" | "cwd" | "head";
      readonly prefix?: string;
      readonly cwd?: string;
    }
  | { readonly decision: "kept"; readonly via: "cwd" | "head" }
  | { readonly decision: "unknown" };
