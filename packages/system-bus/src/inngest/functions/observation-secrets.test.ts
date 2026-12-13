import { describe, expect, test } from "bun:test";
import { redactJoelMessage } from "../../lib/notify-joel";
import { REDACTED_SECRET, redactSecrets } from "./observation-secrets";
import { sanitizeObservationText, sanitizeObservationTranscript } from "./observation-sanitize";
import { normalizeObservations } from "./observe-session-noted";
import { mainRedactSecrets } from "./observation-secrets.main.fixture";

const run = (seed: string, length: number) =>
  seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
const hex = (length: number) => run("9f3a0c7be21d4856", length);
const alnum = (length: number) => run("Q7mZp2Lx9Tk4Wb8R", length);

const planted = {
  githubUser: ["ghu", alnum(36)].join("_"),
  githubPat: ["ghp", alnum(36)].join("_"),
  githubServer: ["ghs", alnum(36)].join("_"),
  openai: ["sk", "proj", alnum(40)].join("-"),
  anthropic: ["sk", "ant", "api03", alnum(48)].join("-"),
  inngestSigning: ["signkey", "prod", hex(64)].join("-"),
  inngestEvent: alnum(86),
  livekitKey: `API${alnum(12)}`,
  livekitSecret: alnum(43),
  jwt: ["eyJ" + alnum(20), "eyJ" + alnum(30), alnum(43)].join("."),
  aws: `AKIA${"Q7MZP2LX9TK4WB8R"}`,
  bearer: alnum(40),
};

const maskCases: readonly (readonly [string, string])[] = [
  ["GitHub user token", `pushed with ${planted.githubUser} today`],
  ["GitHub PAT", `token ${planted.githubPat}`],
  ["GitHub server token", planted.githubServer],
  ["OpenAI key", `uses ${planted.openai} for embeddings`],
  ["Anthropic key", planted.anthropic],
  ["Inngest signing key", `requests signed with ${planted.inngestSigning} pass`],
  ["Inngest event key", `INNGEST_EVENT_KEY=${planted.inngestEvent}`],
  ["Inngest event key in prose", `the inngest event key is ${planted.inngestEvent}`],
  ["LiveKit API key", `LIVEKIT_API_KEY="${planted.livekitKey}"`],
  ["LiveKit secret", `livekit_api_secret: ${planted.livekitSecret}`],
  ["JWT", `session cookie ${planted.jwt}`],
  ["AWS key", planted.aws],
  ["Bearer token", `Authorization: Bearer ${planted.bearer}`],
];

const pem = [
  ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
  alnum(70),
  alnum(70),
  ["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
].join("\n");

const prose = [
  "Joel prefers pnpm over npm; the token budget was 150000 and the secret santa list is done.",
  "Commit 9396d92 merged the executor log rotation; auth: requiredForAllRoutes on every route.",
  "The password reset flow lives in apps/web/app/reset.",
  "Usage so far: tokens: 1500000000000 across the week.",
].join("\n");

const captureLine = `Assistant: set INNGEST_EVENT_KEY=${planted.inngestEvent} and LIVEKIT_API_SECRET=${planted.livekitSecret}, pushed with ${planted.githubUser}.`;

describe("redactSecrets", () => {
  test.each(maskCases)("masks %s", (_name, input) => {
    const output = redactSecrets(input);
    expect(output).toContain(REDACTED_SECRET);
    for (const value of Object.values(planted)) {
      expect(output).not.toContain(value);
    }
  });

  test("masks a PEM private key across lines", () => {
    expect(redactSecrets(`key:\n${pem}\ndone`)).toBe(`key:\n${REDACTED_SECRET}\ndone`);
  });

  test("leaves ordinary observation prose alone", () => {
    expect(redactSecrets(prose)).toBe(prose);
  });
});

const password = alnum(14);
const login = ["admin", password].join(":");
const jwtParts = { header: `eyJ${alnum(12)}`, payload: `eyJ${alnum(20)}`, signature: alnum(16) };
const jwt = [jwtParts.header, jwtParts.payload, jwtParts.signature].join(".");

// Non-ASCII characters: `{6,}` under /u counts code points, so an astral
// character is one character of a password, not two.
const ASTRAL = "\u{1D4B3}";
const BMP = "\u00E9";

/** User and password lengths at 5 and 6 code points, with astral and BMP non-ASCII inside. */
function codePointCases(): { input: string; masked: boolean }[] {
  const passwords = [
    [`abcd${ASTRAL}`, false],
    [`abcde${ASTRAL}`, true],
    [`${BMP}${ASTRAL}${BMP}${ASTRAL}${BMP}`, false],
    [`${BMP}${ASTRAL}${BMP}${ASTRAL}${BMP}${ASTRAL}`, true],
    [BMP.repeat(5), false],
    [BMP.repeat(6), true],
    [ASTRAL.repeat(3), false],
    [ASTRAL.repeat(5), false],
    [ASTRAL.repeat(6), true],
  ] as const;
  const users = ["u", BMP, ASTRAL, `u${ASTRAL}${BMP}`];
  const cases: { input: string; masked: boolean }[] = [];
  for (const scheme of ["9", "DB_postgres", "postgres", "x_9"]) {
    for (const user of users) {
      for (const [password, masked] of passwords) {
        cases.push({ input: `${scheme}://${user}:${password}@h`, masked });
      }
    }
  }
  return cases;
}

// Opening and closing quotes: ASCII, then typographic pairs, where the
// closing quote is initial or final quote punctuation (`\p{Pi}`, `\p{Pf}`)
// and German `„` opens with a low-9 mark Unicode files as open punctuation.
const QUOTE_PAIRS = [
  ["'", "'"],
  ['"', '"'],
  ["`", "`"],
  ["\u201C", "\u201D"],
  ["\u2018", "\u2019"],
  ["\u00AB", "\u00BB"],
  ["\u2039", "\u203A"],
  ["\u201E", "\u201C"],
] as const;

// Quoted paths with spaces next to credential URLs, as wiki-edition-build
// receipts carry them. Built from pieces: `home` is a made-up home directory.
const home = ["", "home", "alice"].join("/");
function wikiReceiptCorpus(): string[] {
  const passwords = [alnum(10), `ab${ASTRAL}cd${BMP}f`];
  const dirs = [
    "Private Client",
    "Cl\u00EFent \u00DCnterlagen",
    "\u6570\u636E \u76EE\u5F55",
    `${ASTRAL}\u{1D4B4} notes`,
  ];
  const pw = passwords[0];
  const inputs = [
    // The #122 repro: a widened rule swallowed the closing quote here.
    `see '${home}/Private Client/draft 9://u:abcdefgh'@tail`,
    `9://u:${pw}@db/Private Dir/notes.md failed`,
    `x_http://u:${pw}@db/Private/dir and more`,
    `'${home}/Private Client/a b' then DB_postgres://u:${pw}@db and '/srv/Other Dir/c d'`,
  ];
  const schemes = ["9", "DB_postgres", "x_mysql+ssl", "postgres", "-9", "x_http"];
  // A dotted host and an email address right after the `[REDACTED]@` boundary.
  const tails = [
    "@tail",
    "@db/Private Dir/x",
    "@",
    "/x@db",
    "",
    ":5432",
    "@db.host-a.example.net",
    "@db.host-a.example.net:5432/Private Dir/x",
    "@alice@example.net",
  ];
  for (const [open, close] of QUOTE_PAIRS) {
    for (const scheme of schemes) {
      for (const tail of tails) {
        for (const dir of dirs) {
          for (const password of passwords) {
            const url = `${scheme}://u:${password}${tail}`;
            inputs.push(
              `see ${open}${home}/${dir}/draft ${url}${close} done`,
              `see ${open}${home}/${dir}/draft ${url}${close}@tail`,
              `see ${open}${home}/${dir}/draft${close} ${url} done`,
              `see ${url} ${open}${home}/${dir}/draft${close}`,
              `see ${open}~/${dir}/${url}${close}`,
              `see ${open}${url}${close}@db.host-a.example.net`,
              `see ${open}${url}${close}@alice@example.net`,
              `cd ${home}/${dir.split(" ")[0]}/${url}`,
            );
          }
        }
      }
    }
  }
  return inputs;
}

// Six (and two to seven) dot-joined `eyJ` + 8-character segments: overlapping
// JWT starts are skipped, then the next non-overlapping one is masked.
const eyJSegments = (count: number) => Array.from({ length: count }, () => "eyJaaaaaaaa").join(".");

// Characters that are word characters only under /iu (the Kelvin sign folds
// to `k`, the long s to `s`) or are astral, placed right before and after each
// candidate type.
const unicodeNeighbours = ["\u212A", "\u017F", "\u{1D4B3}", "\u{1F400}"];
function unicodeBoundaryCorpus(): string[] {
  const candidates = [
    ...Object.values(planted),
    `key ${hex(40)}`,
    `token=${alnum(20)}`,
    `Bearer ${alnum(20)}`,
    jwt,
    `postgres://${login}@db`,
    `9://${login}@db`,
    `DB_postgres://${login}@db`,
    `xoxb-${alnum(12)}`,
    `github_pat_${alnum(24)}`,
    eyJSegments(3),
  ];
  const inputs: string[] = [];
  for (const char of unicodeNeighbours) {
    for (const candidate of candidates) {
      inputs.push(`${char}${candidate}`, `${candidate}${char}`, `a${char}${candidate} end`);
    }
    // Keywords spelled with the folding characters: `\u212Aey`, `\u017Fecret`.
    inputs.push(
      `\u212Aey ${hex(40)}`,
      `api_\u212Aey=${alnum(20)}`,
      `\u017Fecret: ${alnum(20)}`,
      `pa\u017F\u017Fword=${alnum(20)}`,
      `${char}key${char} ${hex(40)}`,
    );
  }
  return inputs;
}

/** Short inputs where every start rule of the rewritten and added URL patterns is exercised. */
function parityCorpus(): string[] {
  const inputs = [
    "",
    " ",
    "\n",
    ...maskCases.map(([, input]) => input),
    `key:\n${pem}\ndone`,
    prose,
    `User: deploy it\n${captureLine}`,
    `The worker reads INNGEST_EVENT_KEY=${planted.inngestEvent} from env.`,
    `LiveKit secret is ${planted.livekitSecret}`,
    ...Object.values(planted).map((secret) => `value ${secret} end`),
    "see https://example.com/a.b-c",
    `dsn postgres://${login}@db:5432/app and a session ${jwt} in one line`,
    `${jwt}.${jwt}`,
    `${jwtParts.header}.${jwtParts.payload}`,
    `${jwtParts.header}-.${jwtParts.payload}.${jwtParts.signature}`,
    `eyJ${alnum(7)}.${jwtParts.payload}.${jwtParts.signature}`,
    `eyJ${alnum(8)}.eyJ${alnum(8)}.${alnum(8)}`,
    `${jwtParts.header}.${jwtParts.payload}.${alnum(7)}`,
    `eyJ${alnum(9)}-${jwt}`,
    `eyJ-${alnum(4)}-${jwt}`,
    `a://u:${alnum(5)}@ a://u:${alnum(6)}@ a://u:${alnum(6)}/@`,
    `x://a.b://u:${password}@db`,
    `a://${login}@b.c://${login}@`,
    `DB_postgres://u:${password}@h x_mysql+ssl://u:${password}@h 9://u:${password}@h`,
    `9://u:pw'${password}@h 9://u:"pw${password}@h 9://u pw:${password}@h 9://u:${alnum(5)}@h`,
    `]9://u:${password}@h ${REDACTED_SECRET}x_9://${REDACTED_SECRET}@h`,
    ...wikiReceiptCorpus(),
    ...unicodeBoundaryCorpus(),
    ...codePointCases().map(({ input }) => input),
    ...[2, 3, 4, 5, 6, 7].map(eyJSegments),
    ...[2, 3, 4, 5, 6, 7].map((count) => `x-${eyJSegments(count)}.`),
  ];
  const before = [
    "",
    "a",
    "Z9",
    "9",
    "_",
    "x_",
    "+",
    ".",
    "-",
    "--",
    "9.",
    "9-",
    "9+",
    "a_b.",
    "é",
    "'",
    '"',
    " ",
    "/",
    "@",
    "token=",
    "eyJ",
    "eyJ-",
  ];
  const schemes = ["postgres", "p", "9", "9a", "db+pg", "x.y", "a-b", "+a", ".a", "-a", "a.", ""];
  const afterUrl = ["@db:5432/app", "'@db", "@", "/x@", " @", ""];
  const glue = ["", "-", "x-", "_", "a.", "eyJ-", "-eyJ-", "eyJ_", "eyJ12345678-", "--"];
  for (const head of before) {
    for (const scheme of schemes) {
      for (const tail of afterUrl) inputs.push(`${head}${scheme}://${login}${tail}`);
      inputs.push(`${head}${scheme}://${["admin", alnum(5)].join(":")}@db`);
    }
    for (const join of glue) {
      inputs.push(
        `${head}${join}${jwt} end`,
        `${head}${join}${jwt}`,
        `${head}${join}${jwtParts.header}.${jwtParts.payload} end`,
      );
    }
    for (const seed of ["ab.", "ab-", "ab+", "a1-", "eyJ-", "_a.", "9."]) {
      const runText = seed.repeat(12);
      inputs.push(
        `${head}${runText}`,
        `${head}${runText}://${login}@db`,
        `${head}${runText}${jwt}`,
        `${head}${runText}.${jwtParts.payload}.${jwtParts.signature}`,
      );
    }
  }
  return inputs;
}

const URL_RUN = /[A-Za-z0-9+.-]/u;
const NOT_IN_USER = /[\s:/@'"`\p{Pi}\p{Pf}\u201A\u201E]/u;
const NOT_IN_PASSWORD = /[\s@/'"`\p{Pi}\p{Pf}\u201A\u201E]/u;

/**
 * The missed-URL-credential rule written as a plain scan, to compare against:
 * from the start of each [A-Za-z0-9+.-] run, `://`, a user, `:`, a password
 * of 6 or more code points (as `{6,}` counts under /u), then `@`. User and
 * password hold no whitespace, quote, `/` or `@` (nor `:` in the user); they
 * become [REDACTED].
 */
function maskMissedUrlCredentialsSpec(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? "";
    if (!URL_RUN.test(char) || (at > 0 && URL_RUN.test(text[at - 1] ?? ""))) {
      out += char;
      at += 1;
      continue;
    }
    let runEnd = at;
    while (runEnd < text.length && URL_RUN.test(text[runEnd] ?? "")) runEnd += 1;
    const userStart = runEnd + 3;
    let userEnd = userStart;
    while (userEnd < text.length && !NOT_IN_USER.test(text[userEnd] ?? "")) userEnd += 1;
    let passwordEnd = userEnd + 1;
    while (passwordEnd < text.length && !NOT_IN_PASSWORD.test(text[passwordEnd] ?? "")) {
      passwordEnd += 1;
    }
    const matched =
      text.startsWith("://", runEnd) &&
      userEnd > userStart &&
      text[userEnd] === ":" &&
      Array.from(text.slice(userEnd + 1, passwordEnd)).length >= 6 &&
      text[passwordEnd] === "@";
    out += matched ? `${text.slice(at, userStart)}${REDACTED_SECRET}` : text.slice(at, runEnd);
    at = matched ? passwordEnd : runEnd;
  }
  return out;
}

/** True when `after` shows, in order, only text `before` showed: it masks more and reveals nothing. */
function showsOnlyWhatItShowed(before: string, after: string): boolean {
  let cursor = 0;
  for (const part of after.split(REDACTED_SECRET)) {
    const found = before.indexOf(part, cursor);
    if (found < 0) return false;
    cursor = found + part.length;
  }
  return true;
}

/** The strings `output` replaced in `input`: the gaps between the parts it kept. */
function replacedStrings(input: string, output: string): string[] {
  const kept = output.split(REDACTED_SECRET);
  const replaced: string[] = [];
  let cursor = kept[0]?.length ?? 0;
  for (const part of kept.slice(1)) {
    const found = part.length === 0 ? cursor : input.indexOf(part, cursor);
    if (found > cursor) replaced.push(input.slice(cursor, found));
    cursor = found + part.length;
  }
  return replaced;
}

describe("redactSecrets keeps main's output and masks only more", () => {
  // mainRedactSecrets is quadratic on long runs, so it only sees short inputs.
  test("is main's output with only the missed URL credentials masked", () => {
    const corpus = parityCorpus();
    expect(corpus.length).toBeGreaterThan(1000);
    const mismatches = corpus
      .map((input) => ({
        input,
        output: redactSecrets(input),
        expected: maskMissedUrlCredentialsSpec(mainRedactSecrets(input)),
      }))
      .filter(({ output, expected }) => output !== expected);
    expect(mismatches).toEqual([]);
  });

  test("hides every string main hid", () => {
    let mainReplaced = 0;
    for (const input of parityCorpus()) {
      const main = mainRedactSecrets(input);
      const output = redactSecrets(input);
      expect({ input, revealsNothing: showsOnlyWhatItShowed(main, output) }).toEqual({
        input,
        revealsNothing: true,
      });
      // A replaced string main still shows elsewhere (a repeated segment) is not hidden.
      const secrets = replacedStrings(input, main).filter(
        (text) => text.length >= 6 && !text.includes(REDACTED_SECRET) && !main.includes(text),
      );
      for (const secret of secrets) {
        mainReplaced += 1;
        expect({ input, secret, shown: output.includes(secret) }).toEqual({
          input,
          secret,
          shown: false,
        });
      }
    }
    expect(mainReplaced).toBeGreaterThan(500);
  });

  test("masks credentials after a scheme glued by `_` or led by a digit", () => {
    const masked = `://${REDACTED_SECRET}@h`;
    const cases = [
      ["DB_postgres://u:secretpw@h", `DB_postgres${masked}`],
      // Main already masked this one from `ssl`, a word start after the `+`.
      ["x_mysql+ssl://u:pw123456@h", `x_mysql+${REDACTED_SECRET}h`],
      ["x_mysql_ssl://u:pw123456@h", `x_mysql_ssl${masked}`],
      ["9://u:pw123456@h", `9${masked}`],
      ['url="DB_postgres://u:pw123456@h"', `url="DB_postgres${masked}"`],
      ["'9://u:pw123456@h'", `'9${masked}'`],
      ["`x_9ssl://u:pw123456@h/db`", `\`x_9ssl${masked}/db\``],
    ] as const;
    for (const [input, expected] of cases) {
      expect({ input, output: redactSecrets(input) }).toEqual({ input, output: expected });
    }
  });

  test("counts user and password length in code points, as the regex does", () => {
    for (const { input, masked } of codePointCases()) {
      const output = redactSecrets(input);
      expect({ input, output }).toEqual({
        input,
        output: maskMissedUrlCredentialsSpec(mainRedactSecrets(input)),
      });
      expect({ input, masked: output !== input }).toEqual({ input, masked });
      // Letter-led schemes are main's rule: the same count, on main itself.
      if (input.startsWith("postgres")) expect(output).toBe(mainRedactSecrets(input));
    }
  });

  test("never matches across a quote, whitespace or a short password", () => {
    for (const input of [
      "9://u:pw'123456@h",
      '9://u:"pw123456@h',
      "9://u`x:pw123456@h",
      "9://u x:pw123456@h",
      "9://u:pw12 3456@h",
      "9://u:pw123@h",
      "DB_://u:pw123456@h",
      "9://u:pw\u201D123456@h",
      "9://u\u2019x:pw123456@h",
      "9://u:pw\u201E123456@h",
      "9://u\u201Ax:pw123456@h",
    ]) {
      expect(redactSecrets(input)).toBe(input);
    }
  });

  test.each(QUOTE_PAIRS)(
    "%s…%s: keeps the closing quote and borrows no @ outside the quotation",
    (open, close) => {
      for (const inside of ["9://u:abcdefgh", `${home}/Private Client/draft 9://u:abcdefgh`]) {
        for (const after of ["@tail", "@db.host-a.example.net", "@alice@example.net"]) {
          // The fleet desk's repro, in each pair: a quote-crossing match turned
          // `see “9://u:abcdefgh”@tail` into `see “9://[REDACTED]@tail`.
          const input = `see ${open}${inside}${close}${after}`;
          expect(redactSecrets(input)).toBe(input);
        }
      }
      // A credential whose `@` is inside the quotation is still masked there.
      expect(redactSecrets(`see ${open}9://u:abcdefgh@h${close}@tail`)).toBe(
        `see ${open}9://${REDACTED_SECRET}@h${close}@tail`,
      );
    },
  );

  test("a wiki receipt line hides everything main's pipeline hid", () => {
    // wiki-edition-build runs redactSecrets, then redactJoelMessage per line.
    // A word main's pipeline dropped (a directory, a host, a password) stays
    // dropped, and so does every letter-or-digit fragment of it down to 2
    // code points, non-ASCII included: each one main's output no longer
    // shows must be absent from ours too.
    const placeholders = /\[(?:REDACTED|address|host|path)\]/gu;
    const fragments = (text: string) => {
      const found = new Set<string>(text.match(/[\p{L}\p{N}_+.-]{2,}/gu) ?? []);
      for (const run of text.match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
        const chars = Array.from(run);
        for (let start = 0; start < chars.length - 1; start += 1) {
          for (let end = start + 2; end <= chars.length; end += 1) {
            found.add(chars.slice(start, end).join(""));
          }
        }
      }
      return found;
    };
    let hidden = 0;
    const shown: { input: string; fragment: string }[] = [];
    for (const input of wikiReceiptCorpus()) {
      const main = redactJoelMessage(mainRedactSecrets(input)).replace(placeholders, " ");
      const output = redactJoelMessage(redactSecrets(input)).replace(placeholders, " ");
      for (const fragment of fragments(input)) {
        if (main.includes(fragment)) continue;
        hidden += 1;
        if (output.includes(fragment)) shown.push({ input, fragment });
      }
    }
    expect(shown).toEqual([]);
    expect(hidden).toBeGreaterThan(10_000);
    // The #122 repro is untouched: the closing quote still ends the path.
    const repro = `see '${home}/Private Client/draft 9://u:abcdefgh'@tail`;
    expect(redactSecrets(repro)).toBe(repro);
  });

  test("URL credentials are still masked from the same start, keeping the text before it", () => {
    const cases = [
      [`dsn postgres://${login}@db:5432/app`, `dsn ${REDACTED_SECRET}db:5432/app`],
      [`--db-postgres://${login}@db`, `--${REDACTED_SECRET}db`],
      [`9.postgres://${login}@db`, `9.${REDACTED_SECRET}db`],
      [`url="mysql+pymysql://${login}@db"`, `url="${REDACTED_SECRET}db"`],
    ] as const;
    for (const [input, expected] of cases) expect(redactSecrets(input)).toBe(expected);
  });

  test("six eyJ segments mask as two JWTs, skipping the overlapping starts", () => {
    const six = eyJSegments(6);
    expect(redactSecrets(six)).toBe(`${REDACTED_SECRET}.${REDACTED_SECRET}`);
    expect(redactSecrets(six)).toBe(mainRedactSecrets(six));
    expect(redactSecrets(eyJSegments(5))).toBe(`${REDACTED_SECRET}.eyJaaaaaaaa.eyJaaaaaaaa`);
  });

  test("a Kelvin sign, long s or astral character next to a candidate redacts as main did", () => {
    const corpus = unicodeBoundaryCorpus();
    const mismatches = corpus
      .map((input) => ({
        input,
        output: redactSecrets(input),
        expected: maskMissedUrlCredentialsSpec(mainRedactSecrets(input)),
      }))
      .filter(({ output, expected }) => output !== expected);
    expect(mismatches).toEqual([]);
    // Under /iu the Kelvin sign spells `key`, as on main.
    expect(redactSecrets(`\u212Aey ${hex(40)}`)).toBe(`\u212Aey ${REDACTED_SECRET}`);
  });

  test("a JWT is still masked from the same leftmost start, keeping the text before it", () => {
    expect(redactSecrets(`x-${jwt} trailing`)).toBe(`x-${REDACTED_SECRET} trailing`);
    // The leftmost word-boundary `eyJ` wins, even when the header it starts
    // runs through another `eyJ`.
    expect(redactSecrets(`ab-eyJ-x-${jwt}`)).toBe(`ab-${REDACTED_SECRET}`);
    expect(redactSecrets(`pre_${jwt}`)).toBe(`pre_${jwt}`);
  });
});

describe("redactSecrets runs in linear time", () => {
  const MB = 1_000_000;
  const line = (seed: string, end = "") =>
    seed.repeat(Math.floor((MB - end.length) / seed.length)) + end;

  // Main's rules took 50 to 90 s on each URL and JWT rule line here.
  test.each([
    ["URL rule: a run of dots", line("ab.")],
    ["URL rule: a run of dashes", line("ab-")],
    ["URL rule: a run of pluses", line("ab+")],
    ["URL rule: a run of dots ending in ://", line("ab.", "://")],
    ["URL rule: a run of dashes ending in ://user:", line("a-", "://u:")],
    ["JWT rule: a run of eyJ- starts", line("eyJ-")],
    ["JWT rule: a run of eyJ- starts with a payload", line("eyJ-", `.eyJ${alnum(9)}`)],
    ["JWT rule: a run of eyJ- starts with a payload and a dot", line("eyJ-", `.eyJ${alnum(9)}.`)],
    ["missed-URL rule: a run of digits and dots", line("9.")],
    ["missed-URL rule: `_`-glued runs ending in ://user:", line("_9.", "://u:")],
    ["missed-URL rule: a long user", `9://${line("u")}`],
    ["missed-URL rule: a long password", `9://u:${line("p")}`],
    ["missed-URL rule: many short tails", line("9://u:pwpwpw/")],
    ["missed-URL rule: many scheme starts", line("_9://")],
    ["missed-URL rule: many tails cut by typographic quotes", line("9://u:pwpwpw”@„")],
  ])("%s finishes in under 500 ms", (_name, input) => {
    const started = performance.now();
    const output = redactSecrets(input);
    const elapsed = performance.now() - started;
    expect(output).toBe(input);
    expect(elapsed).toBeLessThan(500);
  });

  // Not adversarial for main, which matches these on its first start. It
  // checks the new rules' lazy prefix, which walks the whole run to the start.
  test("a 1 MB run with a credential at its end masks it in under 500 ms", () => {
    const urlLine = line("1.", `a://${login}@db`);
    const jwtLine = line("1-", `-${jwt}`);
    const started = performance.now();
    expect(redactSecrets(urlLine)).toBe(urlLine.replace(`a://${login}@`, REDACTED_SECRET));
    expect(redactSecrets(jwtLine)).toBe(jwtLine.replace(jwt, REDACTED_SECRET));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("redactSecrets scales linearly where the lookahead passes but no start matches", () => {
  const a8 = "a".repeat(8);
  // Each shape at about 10k, 100k and 1M characters, with its expected output.
  const shapes = [
    [
      "JWT: a `1-` run whose only `eyJ` header is too short",
      (n: number) => `${"1-".repeat(n)}eyJx.eyJ${a8}.${a8}`,
      (input: string) => input,
      2,
    ],
    [
      "JWT: an `eyJ-` run one signature character short",
      (n: number) => `${"eyJ-".repeat(n)}.eyJ${a8}.${"a".repeat(7)}`,
      (input: string) => input,
      4,
    ],
    [
      // With the lookahead passing, the run's first `eyJ` always matches.
      "JWT: an `eyJ-` run with a full tail",
      (n: number) => `${"eyJ-".repeat(n)}.eyJ${a8}.${a8}`,
      () => REDACTED_SECRET,
      4,
    ],
    [
      // Main's URL rule finds no letter start; the missed-URL rule masks it.
      "URL: a `1.` run with no letter start",
      (n: number) => `${"1.".repeat(n)}1://u:aaaaaa@`,
      (input: string) => input.replace("://u:aaaaaa@", `://${REDACTED_SECRET}@`),
      2,
    ],
  ] as const;

  const fastest = (input: string) => {
    let best = Number.POSITIVE_INFINITY;
    let output = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = performance.now();
      output = redactSecrets(input);
      best = Math.min(best, performance.now() - started);
    }
    return { output, ms: best };
  };

  test.each(shapes)("%s", (_name, build, expected, seedLength) => {
    const small = build(10_000 / seedLength);
    // Main is quadratic here but still quick at 10k characters.
    expect(redactSecrets(small)).toBe(maskMissedUrlCredentialsSpec(mainRedactSecrets(small)));
    const timings = [10_000, 100_000, 1_000_000].map((size) => {
      const input = build(size / seedLength);
      const { output, ms } = fastest(input);
      expect(output).toBe(expected(input));
      return ms;
    });
    const [, at100k = 0, at1M = 0] = timings;
    expect(at1M).toBeLessThan(500);
    // Linear is about 10x per decade; quadratic is 100x.
    expect(at1M).toBeLessThan(Math.max(40 * at100k, 50));
  });
});

describe("observer capture paths mask planted keys", () => {
  test("the transcript sent to the observer model", () => {
    const sanitized = sanitizeObservationTranscript(`User: deploy it\n${captureLine}`);
    expect(sanitized).toContain(REDACTED_SECRET);
    for (const value of [planted.inngestEvent, planted.livekitSecret, planted.githubUser]) {
      expect(sanitized).not.toContain(value);
    }
  });

  test("an observation fact before it is stored", () => {
    const fact = sanitizeObservationText(
      `The worker reads INNGEST_EVENT_KEY=${planted.inngestEvent} from env.`,
    );
    expect(fact).not.toBeNull();
    expect(fact).not.toContain(planted.inngestEvent);
  });

  test("a session/observation.noted summary before it is indexed", () => {
    const docs = normalizeObservations(
      [{ summary: `LiveKit secret is ${planted.livekitSecret}` }],
      "evt-1",
    );
    expect(docs).toHaveLength(1);
    expect(docs[0]?.observation).not.toContain(planted.livekitSecret);
    expect(docs[0]?.observation).toContain(REDACTED_SECRET);
  });
});
