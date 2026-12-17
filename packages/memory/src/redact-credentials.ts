import { createHash } from "node:crypto";

/**
 * Credential shapes the session index must never hold (sec 2026-12-17: the index held 99 live-shaped
 * credentials readable by any agent with session search). Each match becomes
 * `[REDACTED:<kind>:<sha256 prefix 8>]`, so chunks stay searchable and a leaked value can still be matched
 * by hash against custody. Derived index only: transcripts are never rewritten.
 *
 * Every pattern runs in time linear in the input, including one very long line:
 * - each starts with a literal prefix, so an attempt begins only where that prefix sits;
 * - after the prefix comes one character class with a minimum length and nothing after it, or a fixed
 *   length, so a failing attempt reads at most that minimum and a successful one consumes what it reads;
 * - separators and labels have explicit upper bounds, and no quantifier is nested inside another
 *   unbounded quantifier.
 * PEM private keys are matched by a scanner (below), not a lazy `[\s\S]*?` regex, which went quadratic
 * on stray BEGIN markers.
 *
 * Redaction runs on the whole turn text before the 32,000-char turn clip (see chunking.ts), so a key
 * is never cut into a fragment that a minimum-length pattern no longer recognises.
 */
const SHAPES: ReadonlyArray<readonly [kind: string, pattern: RegExp]> = [
  ["inngest_signkey", /signkey-(?:prod|test|branch)-[0-9a-f]{64}/g],
  ["stripe_secret", /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}/g],
  ["stripe_whsec", /\bwhsec_[0-9A-Za-z+/=]{20,}/g],
  ["github_token", /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{36,}/g],
  ["github_pat", /\bgithub_pat_[A-Za-z0-9_]{50,}/g],
  // AKIA: long-term access key ID. ASIA: STS temporary access key ID.
  ["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  // xoxb/xoxp/xoxa/xoxs/xoxe/xoxo/xoxr, rotating `xoxe.xoxp-` tokens, and `xapp-` app-level tokens.
  ["slack_token", /\b(?:xox(?:[abeoprs]|e\.xox[bp])|xapp)-[0-9A-Za-z-]{20,}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{30,}/g],
  ["openai_key", /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{30,}/g],
  // Plain `sk-` keys (legacy OpenAI, 48 chars; other providers reuse the shape). Runs after the
  // typed `sk-*-` shapes above, and the class has no `-`, so `sk-ant-…` and `sk-proj-…` never reach it.
  ["openai_key", /\bsk-[A-Za-z0-9]{32,}/g],
  ["planetscale", /\bpscale_(?:pw|tkn|oauth)_[A-Za-z0-9_-]{20,}/g],
  ["tailscale_key", /\btskey-[a-z]{1,16}-[A-Za-z0-9-]{20,}/g],
];

/**
 * Postmark server and account tokens are bare UUIDs, so only a UUID right after a Postmark token name
 * counts. Header names are case-insensitive (`x-postmark-server-token`), as are env and config keys.
 * Separators allow quotes, JSON escaping (`\"X-Postmark-Server-Token\":\"…\"`) and up to 64
 * whitespace characters or `\n`/`\r`/`\t` escapes on each side, newlines included. Every
 * repetition is bounded, so a failing attempt costs a constant.
 */
const POSTMARK =
  /((?:X-Postmark-(?:Server|Account)-Token|POSTMARK_(?:SERVER_|API_|ACCOUNT_)?TOKEN)[\\"']{0,6}(?:\s|\\[nrt]){0,64}[:=](?:\s|\\[nrt]){0,64}[\\"']{0,6})([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

const tag = (kind: string, value: string): string =>
  `[REDACTED:${kind}:${createHash("sha256").update(value).digest("hex").slice(0, 8)}]`;

/** A body with fewer base64 characters than this is a placeholder (`…`), not key material. */
const PEM_MIN_BODY_CHARS = 40;
/** A base64 line this long may end in a single space instead of a newline (keys flattened into env vars). */
const PEM_FLATTENED_LINE_CHARS = 40;
/** RFC 1421 encapsulated header lines (`Proc-Type:`, `DEK-Info:`) allowed before the base64. */
const PEM_MAX_HEADER_LINES = 4;
const PEM_MAX_HEADER_LINE_CHARS = 256;
const PEM_MAX_INDENT = 16;
const BEGIN = "-----BEGIN ";
const END = "-----END ";
/** Anchored at a BEGIN marker; the label is at most three short words, then PRIVATE KEY [BLOCK]. */
const PEM_HEADER = /-----BEGIN ((?:[A-Z0-9]{1,20} ){0,3})PRIVATE KEY( BLOCK)?-----/y;

function isBase64(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2b || // +
    code === 0x2f || // /
    code === 0x3d // =
  );
}

/** Length of a line break at `at`: raw `\n`, `\r\n`, `\r`, or JSON-escaped `\\n`, `\\r\\n`, `\\r`. */
function lineBreakAt(text: string, at: number): number {
  const code = text.charCodeAt(at);
  if (code === 0x0a) return 1;
  if (code === 0x0d) return text.charCodeAt(at + 1) === 0x0a ? 2 : 1;
  if (code !== 0x5c) return 0;
  const next = text.charCodeAt(at + 1);
  if (next === 0x6e) return 2; // \n
  if (next === 0x72) return text.startsWith("\\n", at + 2) ? 4 : 2; // \r or \r\n
  return 0;
}

/**
 * Scan a plausible key body from `from`: optional RFC 1421 header lines, then lines of base64 separated
 * by line breaks (raw or JSON-escaped), with short indentation and short trailing whitespace allowed
 * (spaces, tabs). Any carriage return is a line break, never trailing whitespace, so a key wrapped
 * with bare CRs is scanned whole. A long base64 line may also end in one space, as in a key
 * flattened into an env var. Stops at the first character that cannot be key
 * material, so prose (short words, punctuation) ends the scan almost at once. One forward pass, no
 * length cap: a key body longer than any window is still consumed whole.
 */
function scanKeyBody(text: string, from: number): { end: number; base64: number } {
  let at = from;
  let end = from;
  let base64 = 0;
  let headerLines = 0;
  for (;;) {
    let indent = 0;
    while (
      indent < PEM_MAX_INDENT &&
      (text.charCodeAt(at) === 0x20 || text.charCodeAt(at) === 0x09)
    ) {
      at += 1;
      indent += 1;
    }
    if (
      base64 === 0 &&
      headerLines < PEM_MAX_HEADER_LINES &&
      (text.startsWith("Proc-Type:", at) || text.startsWith("DEK-Info:", at))
    ) {
      const limit = Math.min(text.length, at + PEM_MAX_HEADER_LINE_CHARS);
      let stop = at;
      while (stop < limit && lineBreakAt(text, stop) === 0) stop += 1;
      const brk = stop < text.length ? lineBreakAt(text, stop) : 0;
      if (brk === 0) return { end, base64 };
      headerLines += 1;
      at = stop + brk;
      end = at;
      continue;
    }
    const lineStart = at;
    while (at < text.length && isBase64(text.charCodeAt(at))) at += 1;
    const run = at - lineStart;
    let trail = at;
    // Check for a line break first: a bare CR is a break, and must not be eaten as whitespace.
    while (
      trail - at < PEM_MAX_INDENT &&
      lineBreakAt(text, trail) === 0 &&
      isTrailingSpace(text.charCodeAt(trail))
    )
      trail += 1;
    const brk = trail < text.length ? lineBreakAt(text, trail) : 0;
    if (brk > 0) {
      base64 += run;
      at = trail + brk;
      end = at;
      continue;
    }
    if (
      run >= PEM_FLATTENED_LINE_CHARS &&
      text.charCodeAt(at) === 0x20 &&
      isBase64(text.charCodeAt(at + 1))
    ) {
      base64 += run;
      end = at;
      at += 1;
      continue;
    }
    // The last token on a line with no break after it. A short one counts only where a key can end:
    // end of text (cut off), its footer, or a closing quote. Otherwise it is a word of prose.
    if (run > 0 && (run >= PEM_FLATTENED_LINE_CHARS || keyCanEndAt(text, at))) {
      base64 += run;
      end = at;
    }
    return { end, base64 };
  }
}

/** Trailing space or tab on a key line. */
function isTrailingSpace(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

function keyCanEndAt(text: string, at: number): boolean {
  if (at >= text.length) return true;
  const code = text.charCodeAt(at);
  if (code === 0x22 || code === 0x27 || code === 0x60) return true; // " ' `
  if (code === 0x5c && text.charCodeAt(at + 1) === 0x22) return true; // \"
  let probe = at;
  while (probe - at < PEM_MAX_INDENT && text.charCodeAt(probe) === 0x20) probe += 1;
  return text.startsWith(END, probe);
}

/** True when `from..to` is at most a short indentation (the footer's own leading spaces). */
function onlyIndentBetween(text: string, from: number, to: number): boolean {
  if (to < from || to - from > PEM_MAX_INDENT) return false;
  for (let at = from; at < to; at++) {
    const code = text.charCodeAt(at);
    if (code !== 0x20 && code !== 0x09) return false;
  }
  return true;
}

/**
 * Redact PEM private keys in one forward pass. A BEGIN pairs with the first END after it only when
 * that END comes before the next BEGIN, carries the same label, and everything between is a plausible
 * key body (`scanKeyBody` reaches the footer exactly). Prose between a stray header and some footer is
 * never erased. An unpaired BEGIN loses its header and the key body directly after it, however long
 * (a key cut off, say), and nothing else. The BEGIN and END cursors only move forward, and each body
 * scan stops before the next BEGIN, so the pass is O(n) however many stray markers the text holds.
 */
function redactPem(text: string): string {
  let begin = text.indexOf(BEGIN);
  if (begin < 0) return text;
  const parts: string[] = [];
  let copied = 0;
  let nextEnd = -1; // first END at or after the current body start; Infinity when none remain
  while (begin >= 0) {
    PEM_HEADER.lastIndex = begin;
    const header = PEM_HEADER.exec(text);
    if (!header) {
      begin = text.indexOf(BEGIN, begin + BEGIN.length);
      continue;
    }
    const bodyStart = begin + header[0].length;
    const nextBegin = text.indexOf(BEGIN, bodyStart);
    if (nextEnd !== Number.POSITIVE_INFINITY && nextEnd < bodyStart) {
      const found = text.indexOf(END, bodyStart);
      nextEnd = found < 0 ? Number.POSITIVE_INFINITY : found;
    }
    const body = scanKeyBody(text, bodyStart);
    const footer = `${END}${header[1] ?? ""}PRIVATE KEY${header[2] ?? ""}-----`;
    const paired =
      nextEnd !== Number.POSITIVE_INFINITY &&
      (nextBegin < 0 || nextBegin > nextEnd) &&
      onlyIndentBetween(text, body.end, nextEnd) &&
      body.base64 >= PEM_MIN_BODY_CHARS &&
      text.startsWith(footer, nextEnd);
    const stop = paired
      ? nextEnd + footer.length
      : body.base64 >= PEM_MIN_BODY_CHARS
        ? body.end
        : -1;
    if (stop >= 0) {
      parts.push(text.slice(copied, begin), tag("pem_private_key", text.slice(begin, stop)));
      copied = stop;
      begin = nextBegin >= stop ? nextBegin : nextBegin < 0 ? -1 : text.indexOf(BEGIN, stop);
    } else {
      begin = nextBegin;
    }
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

export function redactCredentials(text: string): string {
  let out = redactPem(text);
  for (const [kind, pattern] of SHAPES) {
    out = out.replace(pattern, (value) => tag(kind, value));
  }
  return out.replace(
    POSTMARK,
    (_whole, prefix: string, value: string) => `${prefix}${tag("postmark_token", value)}`,
  );
}
