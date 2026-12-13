import { describe, expect, test } from "bun:test";
import { REDACTED_SECRET, redactSecrets } from "./observation-secrets";
import { sanitizeObservationText, sanitizeObservationTranscript } from "./observation-sanitize";
import { normalizeObservations } from "./observe-session-noted";
import { mainRedactSecrets } from "./wiki-redaction-main.fixture";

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

describe("redactSecrets", () => {
  test.each([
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
  ])("masks %s", (_name, input) => {
    const output = redactSecrets(input);
    expect(output).toContain(REDACTED_SECRET);
    for (const value of Object.values(planted)) {
      expect(output).not.toContain(value);
    }
  });

  test("masks a PEM private key across lines", () => {
    const pem = [
      ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
      alnum(70),
      alnum(70),
      ["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
    ].join("\n");
    expect(redactSecrets(`key:\n${pem}\ndone`)).toBe(`key:\n${REDACTED_SECRET}\ndone`);
  });

  test("leaves ordinary observation prose alone", () => {
    const prose = [
      "Joel prefers pnpm over npm; the token budget was 150000 and the secret santa list is done.",
      "Commit 9396d92 merged the executor log rotation; auth: requiredForAllRoutes on every route.",
      "The password reset flow lives in apps/web/app/reset.",
      "Usage so far: tokens: 1500000000000 across the week.",
    ].join("\n");
    expect(redactSecrets(prose)).toBe(prose);
  });

  test("masks credentials in a URL where the scheme starts with a letter at a word boundary", () => {
    const password = alnum(14);
    const login = ["admin", password].join(":");
    const cases = [
      [`dsn postgres://${login}@db:5432/app`, "dsn "],
      [`--db-postgres://${login}@db`, "--"],
      [`9.postgres://${login}@db`, "9."],
      [`url="mysql+pymysql://${login}@db"`, 'url="'],
    ] as const;
    for (const [input, kept] of cases) {
      const output = redactSecrets(input);
      expect(output).not.toContain(password);
      expect({ input, output }).toMatchObject({
        output: expect.stringMatching(new RegExp(`^${kept}\\[REDACTED\\]`, "u")),
      });
    }
    // A URL with no password stays.
    expect(redactSecrets("see https://example.com/a.b-c")).toBe("see https://example.com/a.b-c");
  });

  // The original rule needs a letter at a word boundary, so these stay. A
  // wider rule changes a shared redactor: its own change, reviewed by the
  // observations owner.
  test.todo("known gap: credentials after `DB_postgres://` or `9://` are not masked", () => {
    const password = alnum(14);
    for (const scheme of ["DB_postgres", "9"]) {
      expect(redactSecrets(`${scheme}://admin:${password}@db`)).not.toContain(password);
    }
  });

  test("matches main's redactSecrets exactly, credential starts included", () => {
    // Only linear-time rewrites, no new matches: a frozen copy of main
    // 85304a79's redactSecrets gives the same output.
    const login = ["admin", alnum(14)].join(":");
    const jwt = ["eyJ" + alnum(10), "eyJ" + alnum(12), alnum(10)].join(".");
    const pieces = [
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
      "é",
      "'",
      " ",
      "token=",
    ];
    const schemes = ["postgres", "9", "db+pg", "x.y", ""];
    const inputs: string[] = [];
    for (const before of pieces) {
      for (const scheme of schemes) {
        for (const after of ["@db:5432/app", "'@db", "@"]) {
          inputs.push(`${before}${scheme}://${login}${after}`);
        }
      }
      for (const glue of ["", "-", "x-", "_", "eyJ-", "-eyJ-"])
        inputs.push(`${before}${glue}${jwt} end`);
    }
    inputs.push(...Object.values(planted).map((secret) => `value ${secret} end`));
    for (const input of inputs) {
      expect({ input, out: redactSecrets(input) }).toEqual({
        input,
        out: mainRedactSecrets(input),
      });
    }
  });

  test("a 1 MB run of dots or dashes is scanned in linear time", () => {
    for (const line of [
      "ab.".repeat(333_333),
      "w.".repeat(500_000),
      "a-".repeat(500_000),
      "x+".repeat(500_000),
      `${"ab.".repeat(333_333)}://`,
      `${"_a.".repeat(333_333)}://u:`,
    ]) {
      const started = performance.now();
      expect(redactSecrets(line)).toBe(line);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  test("a 1 MB run of eyJ- word starts is scanned for a JWT in linear time", () => {
    // Every `-eyJ` is a word-boundary start; the old rule rescanned the run
    // from each one (36 s for the first line). Now each run is tried once.
    const tail = ["", `.eyJ${alnum(9)}`, `.eyJ${alnum(9)}.`];
    for (const end of tail) {
      const line = `${"eyJ-".repeat(250_000)}${end}`;
      const started = performance.now();
      expect(redactSecrets(line)).toBe(line);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });

  test("the JWT rule still masks from the same leftmost start and keeps the prefix", () => {
    // The rule before the linear-time rewrite, for comparison.
    const before = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu;
    const header = `eyJ${alnum(12)}`;
    const payload = `eyJ${alnum(20)}`;
    const signature = alnum(16);
    const jwt = [header, payload, signature].join(".");
    const cases = [
      `cookie ${jwt}`,
      `x-${jwt} trailing`,
      `ab-eyJ-x-${jwt}`,
      `eyJ${alnum(9)}-${jwt}`,
      `pre_${jwt}`,
      `${jwt}.${jwt}`,
      `a.${jwt}`,
      `${header}.${payload}`,
      `${header}-.${payload}.${signature}`,
      `eyJ${alnum(7)}.${payload}.${signature}`,
      `${header}.${payload}.${alnum(7)}`,
    ];
    for (const input of cases) {
      expect({ input, output: redactSecrets(input) }).toEqual({
        input,
        output: input.replace(before, REDACTED_SECRET),
      });
    }
    expect(redactSecrets(`x-${jwt} trailing`)).toBe(`x-${REDACTED_SECRET} trailing`);
  });
});

describe("observer capture paths mask planted keys", () => {
  const line = `Assistant: set INNGEST_EVENT_KEY=${planted.inngestEvent} and LIVEKIT_API_SECRET=${planted.livekitSecret}, pushed with ${planted.githubUser}.`;

  test("the transcript sent to the observer model", () => {
    const sanitized = sanitizeObservationTranscript(`User: deploy it\n${line}`);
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
