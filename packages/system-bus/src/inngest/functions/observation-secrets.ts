export const REDACTED_SECRET = "[REDACTED]";

const SECRET_KEYWORD =
  "(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|bearer|auth(?:orization)?|signing[_-]?key|event[_-]?key|credential|private[_-]?key)";

const SECRET = REDACTED_SECRET;

/** One replace step: a global pattern and what each match (with its groups) becomes. */
export type SecretRule = readonly [RegExp, (groups: ArrayLike<string | undefined>) => string];

const label = (): string => SECRET;
const keepFirstGroup = (groups: ArrayLike<string | undefined>): string =>
  `${groups[1] ?? ""}${SECRET}`;

// Shaped secrets before the URL credential rule, applied in order.
const SHAPED_SECRET_RULES: readonly SecretRule[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, label],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu, label],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu, label],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/gu, label],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/gu, label],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, label],
  [/\bsignkey-(?:prod|test|branch)-[0-9a-f]{16,}\b/gu, label],
  // A JWT (eyJ<header>.eyJ<payload>.<signature>) starts at a word boundary:
  // the start of an [A-Za-z0-9_-] run, or just after a `-` inside one. Trying
  // each `-eyJ` start separately rescanned the run from every one (a 1 MB
  // `eyJ-eyJ-...` line was quadratic). Now a run is tried once, from its first
  // character: the lookahead checks once that the run is followed by
  // `.eyJ<payload>.<signature>`, then the lazy prefix (empty first) finds the
  // same leftmost `eyJ` start as before and keeps the text in front of it.
  // What is matched and replaced is unchanged.
  [
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8})((?:[A-Za-z0-9_-]*?-)??)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu,
    keepFirstGroup,
  ],
];

// Credentials in a URL (scheme://user:pass@). Both forms match a scheme run
// from its first character only, so a long run of dots or dashes is scanned
// once, not once per position (a 1 MB `ab.ab.…` line took ~47 s with the old
// unanchored `\b[A-Za-z]` start).
const URL_CREDENTIAL_TAIL = String.raw`:\/\/[^\s:/@]+:[^\s@/]{6,}@`;

// From the run start: every span the old `\b[A-Za-z]` start matched, widened
// to the run start (`--db-postgres://`, `9.postgres://`), plus starts the old
// rule missed (`DB_postgres://`, `9://`).
const URL_CREDENTIAL_AT_RUN = new RegExp(
  String.raw`(?<![A-Za-z0-9+.-])[A-Za-z0-9+.-]*${URL_CREDENTIAL_TAIL}`,
  "gu",
);

// The old rule's exact matches and replacement, in linear time: the
// lookahead checks once per run that a credential follows, then the lazy
// prefix finds the old rule's leftmost start, a letter at a word boundary
// (the run start when not after `_`, or just after a `+`, `.` or `-`), and
// keeps the text in front of it.
const URL_CREDENTIAL_AT_WORD = new RegExp(
  String.raw`(?<![A-Za-z0-9+.-])(?=[A-Za-z0-9+.-]*${URL_CREDENTIAL_TAIL})((?<!_)|[A-Za-z0-9+.-]*?[+.-])[A-Za-z][A-Za-z0-9+.-]*${URL_CREDENTIAL_TAIL}`,
  "gu",
);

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

function secretRules(urlCredential: SecretRule): readonly SecretRule[] {
  return [
    ...SHAPED_SECRET_RULES,
    urlCredential,
    [BEARER_PATTERN, keepFirstGroup],
    [
      ASSIGNED_SECRET_PATTERN,
      (groups) => {
        const value = groups[2] ?? "";
        return looksLikeSecretValue(value) ? `${groups[1] ?? ""}${SECRET}` : (groups[0] ?? "");
      },
    ],
    [NEARBY_SECRET_PATTERN, keepFirstGroup],
  ];
}

/** The rules redactSecrets applies, in order. */
export const SECRET_RULES = secretRules([URL_CREDENTIAL_AT_RUN, label]);

/**
 * The same rules with the URL credential rule's older word-start form, which
 * matches fewer starts and keeps the text before the scheme's first letter.
 * Its output is what later rules (paths, hosts) were written against;
 * wiki-edition-build runs those over it and hides SECRET_RULES' extra spans
 * afterwards, so the wider rule cannot change what the later rules see.
 */
export const WORD_START_SECRET_RULES = secretRules([URL_CREDENTIAL_AT_WORD, keepFirstGroup]);

export function applySecretRules(text: string, rules: readonly SecretRule[]): string {
  let redacted = text;
  for (const [pattern, replace] of rules) {
    redacted = redacted.replace(pattern, (...groups: string[]) => replace(groups));
  }
  return redacted;
}

export function redactSecrets(text: string): string {
  return applySecretRules(text, SECRET_RULES);
}
