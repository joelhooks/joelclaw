import { describe, expect, test } from "bun:test";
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

/** Short inputs where every start rule of the two rewritten patterns is exercised. */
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

describe("redactSecrets matches main for every input", () => {
  // mainRedactSecrets is quadratic on long runs, so it only sees short inputs.
  test("parity with a frozen copy of main over the corpus", () => {
    const corpus = parityCorpus();
    expect(corpus.length).toBeGreaterThan(1000);
    const mismatches = corpus
      .map((input) => ({ input, output: redactSecrets(input), main: mainRedactSecrets(input) }))
      .filter(({ output, main }) => output !== main);
    expect(mismatches).toEqual([]);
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

  // Main's rules took 50 to 90 s on each of these 1 MB lines.
  test.each([
    ["URL rule: a run of dots", line("ab.")],
    ["URL rule: a run of dashes", line("ab-")],
    ["URL rule: a run of pluses", line("ab+")],
    ["URL rule: a run of dots ending in ://", line("ab.", "://")],
    ["URL rule: a run of dashes ending in ://user:", line("a-", "://u:")],
    ["JWT rule: a run of eyJ- starts", line("eyJ-")],
    ["JWT rule: a run of eyJ- starts with a payload", line("eyJ-", `.eyJ${alnum(9)}`)],
    ["JWT rule: a run of eyJ- starts with a payload and a dot", line("eyJ-", `.eyJ${alnum(9)}.`)],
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
