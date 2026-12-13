/**
 * Test-only: a frozen copy of main 85304a79's redaction, so the parity and
 * corpus tests compare against what main actually did instead of calling the
 * candidate's own code. Do not edit to follow the candidate; this file is the
 * baseline "redaction only ever grows" is measured against.
 *
 * Copied from 85304a79:
 * - redactSecrets (inngest/functions/observation-secrets.ts)
 * - redactJoelMessage (lib/notify-joel.ts)
 * - redactLine and redactFull (inngest/functions/wiki-edition-build.ts)
 *
 * Some of these rules are quadratic on long runs; use only on short inputs.
 */
import { isIP } from "node:net";

const REDACTED_SECRET = "[REDACTED]";

const SECRET_KEYWORD =
  "(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|bearer|auth(?:orization)?|signing[_-]?key|event[_-]?key|credential|private[_-]?key)";

const SHAPED_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/gu,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  /\bsignkey-(?:prod|test|branch)-[0-9a-f]{16,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
  /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@/gu,
];

const ASSIGNED_SECRET_PATTERN = new RegExp(
  `(${SECRET_KEYWORD}[A-Za-z0-9_-]*["']?\\s*(?:[:=]|=>)\\s*["']?)([^\\s"',;]{12,})`,
  "giu",
);

const NEARBY_SECRET_PATTERN = new RegExp(
  `((?:${SECRET_KEYWORD}|\\bkey\\b)[^\\n]{0,24}?)(?<![A-Za-z0-9+/_-])([A-Fa-f0-9]{32,}|[A-Za-z0-9+/_-]{32,}={0,2})(?![A-Za-z0-9+/_-])`,
  "giu",
);

const BEARER_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/gu;

function looksLikeSecretValue(value: string): boolean {
  return !value.startsWith("[REDACTED") && /[A-Za-z]/u.test(value) && /[0-9]/u.test(value);
}

export function mainRedactSecrets(text: string): string {
  let redacted = text;
  for (const pattern of SHAPED_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTED_SECRET);
  }
  redacted = redacted.replace(BEARER_PATTERN, `$1${REDACTED_SECRET}`);
  redacted = redacted.replace(ASSIGNED_SECRET_PATTERN, (match, prefix: string, value: string) =>
    looksLikeSecretValue(value) ? `${prefix}${REDACTED_SECRET}` : match,
  );
  redacted = redacted.replace(NEARBY_SECRET_PATTERN, `$1${REDACTED_SECRET}`);
  return redacted;
}

/** Keep actionable basenames, not machine names or directory layouts. */
export function mainRedactJoelMessage(message: string): string {
  const basenames: string[] = [];
  const redactPath = (path: string): string => {
    const parts = path
      .replace(/[.,;:!?)\]]+$/u, "")
      .split(/[\\/]/u)
      .filter(Boolean);
    basenames.push(parts.at(-1) ?? "[path]");
    const punctuation = path.match(/[.,;:!?)\]]+$/u)?.[0] ?? "";
    return `\uE000${basenames.length - 1}\uE001${punctuation}`;
  };
  return message
    .replace(/https?:\/\/[^\s<>"'`]+/giu, "[address]")
    .replace(
      /(["'`])((?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\n]*?)\1/giu,
      (_, _quote: string, path: string) => redactPath(path),
    )
    .replace(/(?<![\w/])(?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\s<>"'`]+/giu, redactPath)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "[address]")
    .replace(/\[?[\da-f]*:[\da-f:]+(?:%[\w.-]+)?\]?/giu, (candidate) =>
      isIP(candidate.replace(/^\[|\]$/gu, "")) ? "[address]" : candidate,
    )
    .replace(/(?<![\w/.-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}\b/giu, "[host]")
    .replace(/\b(host(?:name)?[=: ]+|ssh\s+)(?:[\w.-]+@)?[\w.-]+/giu, "$1[host]")
    .replace(/\bon\s+[\w.-]+\s+(failed|unreachable|refused)\b/giu, "on [host] $1")
    .replace(/[\w.-]+:(?=\uE000)/gu, "[host]:")
    .replace(/\uE000(\d+)\uE001/gu, (_, index: string) => basenames[Number(index)] ?? "[path]")
    .replace(/`/gu, "")
    .split("")
    .filter(
      (char) =>
        char === "\n" || char === "\t" || (char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
    )
    .join("")
    .slice(0, 1_500);
}

const REDACT_PIECE_CHARS = 1_400;

function redactLine(line: string): string {
  if (line.length <= REDACT_PIECE_CHARS) return mainRedactJoelMessage(line);
  const pieces: string[] = [];
  let rest = line;
  while (rest.length > REDACT_PIECE_CHARS) {
    const window = rest.slice(0, REDACT_PIECE_CHARS);
    const space = window.search(/\s(?=\S*$)/u);
    let cut = space > 0 ? space + 1 : window.lastIndexOf("/");
    if (cut <= 0) cut = REDACT_PIECE_CHARS;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces.map((piece) => mainRedactJoelMessage(piece)).join("");
}

/** Main's whole-text redaction: secrets over everything, then each line. */
export function mainRedactFull(text: string): string {
  return mainRedactSecrets(text).split("\n").map(redactLine).join("\n");
}

/**
 * What main put in a phase error for one stream: redactFull, then the
 * secrets pass phaseError runs over the composed error. That last pass sees
 * the text after redactJoelMessage dropped control characters, so it can
 * hide a key a control character split.
 */
export function mainRedactStream(text: string): string {
  return mainRedactSecrets(mainRedactFull(text));
}
