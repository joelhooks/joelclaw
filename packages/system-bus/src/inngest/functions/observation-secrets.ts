export const REDACTED_SECRET = "[REDACTED]";

const SECRET_KEYWORD =
  "(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|bearer|auth(?:orization)?|signing[_-]?key|event[_-]?key|credential|private[_-]?key)";

const SECRET = REDACTED_SECRET;

// Each pattern with its replacement, applied in order. Two patterns are
// rewritten for linear time; both match and replace exactly what the original
// patterns did (the tests check this against a frozen copy).
const SHAPED_SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, SECRET],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, SECRET],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, SECRET],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/gu, SECRET],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, SECRET],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, SECRET],
  [/\bsignkey-(?:prod|test|branch)-[0-9a-f]{16,}\b/gu, SECRET],
  // A JWT (eyJ<header>.eyJ<payload>.<signature>) starts at a word boundary:
  // the start of an [A-Za-z0-9_-] run, or just after a `-` inside one. Trying
  // each `-eyJ` start separately rescanned the run from every one (a 1 MB
  // `eyJ-eyJ-...` line was quadratic). Now a run is tried once, from its first
  // character: the lookahead checks once that the run is followed by
  // `.eyJ<payload>.<signature>`, then the lazy prefix (empty first) finds the
  // same leftmost `eyJ` start as before and keeps the text in front of it.
  [
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8})((?:[A-Za-z0-9_-]*?-)??)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    `$1${SECRET}`,
  ],
  // Credentials in a URL (scheme://user:pass@), starting at a letter on a word
  // boundary as `\b[A-Za-z][A-Za-z0-9+.-]*://` did. That form retried every
  // `.`/`-` position of a scheme run (a 1 MB `ab.ab.…` line took ~47 s). Now a
  // run is tried once, from its first character: the lookahead checks once
  // that a credential follows, then the lazy prefix finds the same leftmost
  // start (the run start when not after `_`, or just after a `+`, `.` or `-`)
  // and keeps the text in front of it.
  // Known gap, kept from the original: a scheme glued to a word by `_`
  // (`DB_postgres://`) or starting with a digit (`9://`) is not matched.
  // Widening that belongs in its own change, reviewed by the observations owner.
  [
    /(?<![A-Za-z0-9+.-])(?=[A-Za-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@)((?<!_)|[A-Za-z0-9+.-]*?[+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@/gu,
    `$1${SECRET}`,
  ],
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

export function redactSecrets(text: string): string {
  let redacted = text;
  for (const [pattern, replacement] of SHAPED_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  redacted = redacted.replace(BEARER_PATTERN, `$1${REDACTED_SECRET}`);
  redacted = redacted.replace(ASSIGNED_SECRET_PATTERN, (match, prefix: string, value: string) =>
    looksLikeSecretValue(value) ? `${prefix}${REDACTED_SECRET}` : match,
  );
  redacted = redacted.replace(NEARBY_SECRET_PATTERN, `$1${REDACTED_SECRET}`);
  return redacted;
}
