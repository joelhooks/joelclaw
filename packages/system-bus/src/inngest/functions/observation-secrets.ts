export const REDACTED_SECRET = "[REDACTED]";

const SECRET_KEYWORD =
  "(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|bearer|auth(?:orization)?|signing[_-]?key|event[_-]?key|credential|private[_-]?key)";

/**
 * Each shaped pattern with its replacement, applied in order. The JWT and
 * URL-credential rules are written to run in linear time; they match and
 * replace exactly what main's `\beyJ…` and `\b[A-Za-z][A-Za-z0-9+.-]*:\/\/…`
 * did (observation-secrets.test.ts checks this against a frozen copy).
 */
const SHAPED_SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
    REDACTED_SECRET,
  ],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, REDACTED_SECRET],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, REDACTED_SECRET],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/gu, REDACTED_SECRET],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, REDACTED_SECRET],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, REDACTED_SECRET],
  [/\bsignkey-(?:prod|test|branch)-[0-9a-f]{16,}\b/gu, REDACTED_SECRET],
  // JWT: eyJ<header>.eyJ<payload>.<signature>, each part a run of
  // [A-Za-z0-9_-]. The old form tried every word-boundary `eyJ` in a run (the
  // run start, or just after a `-`), and each try scanned to the end of the
  // run: a 1 MB `eyJ-eyJ-…` line was quadratic. Every start in one run shares
  // the same header end, so the run is tried once, from its first character.
  // The lookahead checks the `.eyJ<payload>.<signature>` tail once; then the
  // lazy prefix (empty first, else up to a `-`) finds the same leftmost start
  // as before, and `$1` keeps the text in front of it.
  [
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8})((?:[A-Za-z0-9_-]*?-)??)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    `$1${REDACTED_SECRET}`,
  ],
  // Credentials in a URL: scheme://user:pass@. The old form tried every
  // word-boundary letter in a scheme-shaped run (the run start unless a `_`
  // precedes it, or just after a `+`, `.` or `-`), and each try scanned to the
  // end of the run: a 1 MB `ab.ab.…` line took about 50 s. Every start in one
  // run shares the same `://` tail, so the run is tried once, from its first
  // character, exactly as the JWT rule above. Not widened: a scheme glued to a
  // word by `_` (`DB_postgres://`) or starting with a digit still misses.
  [
    /(?<![A-Za-z0-9+.-])(?=[A-Za-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@)((?<!_)|[A-Za-z0-9+.-]*?[+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@/gu,
    `$1${REDACTED_SECRET}`,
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

/**
 * Credentials in a URL whose scheme the URL-credential rule above never
 * starts on: one glued to a word by `_` (`DB_postgres://`), or one that starts
 * with a digit, `+`, `.` or `-` (`9://`). Runs last, on text every other rule
 * has already redacted, so the result is main's output with more masked and
 * nothing revealed.
 *
 * It masks only `user:password`, keeping `scheme://` and the `@`: the URL
 * keeps the same `/` segments, so `redactJoelMessage` still treats `//…` as a
 * path and `http://…` as an address, and shows nothing it hid before. User
 * and password stop at whitespace and quotes, so a match never crosses the
 * closing quote of a quoted path. Quotes are the ASCII ones plus typographic
 * ones: initial and final quote punctuation (`\p{Pi}`, `\p{Pf}`: “” ‘’ «» ‹›)
 * and the low-9 openers `„` and `‚`, which Unicode files as open
 * punctuation. Linear: a scheme-shaped run is tried once, from its first
 * character.
 */
const MISSED_URL_CREDENTIAL_PATTERN =
  /(?<![A-Za-z0-9+.-])([A-Za-z0-9+.-]+:\/\/)[^\s:/@'"`\p{Pi}\p{Pf}\u201A\u201E]+:[^\s@/'"`\p{Pi}\p{Pf}\u201A\u201E]{6,}(?=@)/gu;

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
  redacted = redacted.replace(MISSED_URL_CREDENTIAL_PATTERN, `$1${REDACTED_SECRET}`);
  return redacted;
}
