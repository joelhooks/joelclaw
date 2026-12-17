import { describe, expect, it } from "vitest";
import { chunkTurns } from "../src/chunking";
import { redactCredentials } from "../src/redact-credentials";

// Fixtures are assembled at runtime from obviously fake filler so no credential-shaped literal sits
// in the repo.
const hex64 = "0123456789abcdef".repeat(4);
const alnum = (n: number) => "Ab3".repeat(Math.ceil(n / 3)).slice(0, n);
const b64 = (n: number) => "QUJD".repeat(Math.ceil(n / 4)).slice(0, n);
const uuid = "3f2a9c1e-7b4d-4e8f-9a1c-0d2e3f4a5b6c";
// PEM armour is assembled at runtime so no source line holds a complete header or footer.
const KEY_WORDS = ["PRIVATE", "KEY"].join(" ");
const DASHES = "-".repeat(5);
const begin = (label = "") => `${DASHES}BEGIN ${label}${KEY_WORDS}${DASHES}`;
const end = (label = "") => `${DASHES}END ${label}${KEY_WORDS}${DASHES}`;
const pem = (label: string, body: string, endLabel = label, nl = "\n") =>
  `${begin(label)}${nl}${body}${nl}${end(endLabel)}`;

const cases: Array<[name: string, kind: string, value: string]> = [
  ["inngest signkey", "inngest_signkey", `signkey-${"prod"}-${hex64}`],
  ["stripe live secret", "stripe_secret", `${"sk"}_live_${alnum(24)}`],
  ["stripe live restricted", "stripe_secret", `${"rk"}_live_${alnum(24)}`],
  ["stripe test secret", "stripe_secret", `${"sk"}_test_${"x".repeat(24)}`],
  ["stripe test restricted", "stripe_secret", `${"rk"}_test_${"x".repeat(24)}`],
  ["stripe webhook secret", "stripe_whsec", `${"whsec"}_${alnum(32)}`],
  ["github token", "github_token", `${"ghp"}_${alnum(36)}`],
  ["github pat", "github_pat", `${"github"}_pat_${alnum(60)}`],
  ["aws long-term key id", "aws_access_key", `${"AKIA"}${"EXAMPLEEXAMPLEXX"}`],
  ["aws temporary key id", "aws_access_key", `${"ASIA"}${"EXAMPLEEXAMPLEXX"}`],
  ["slack bot token", "slack_token", `${"xoxb"}-${alnum(30)}`],
  ["slack rotating token", "slack_token", `${"xoxe"}.xoxp-1-${alnum(30)}`],
  ["slack app token", "slack_token", `${"xapp"}-1-A0EXAMPLE-1234567890-${hex64}`],
  ["anthropic key", "anthropic_key", `${"sk"}-ant-${alnum(40)}`],
  ["openai project key", "openai_key", `${"sk"}-proj-${alnum(40)}`],
  ["openai legacy key", "openai_key", `${"sk"}-${alnum(48)}`],
  ["planetscale", "planetscale", `${"pscale"}_pw_${alnum(32)}`],
  ["tailscale key", "tailscale_key", `${"tskey"}-auth-${alnum(30)}`],
  ["pem pkcs8", "pem_private_key", pem("", b64(64))],
  ["pem rsa", "pem_private_key", pem("RSA ", b64(64))],
  ["pem openssh", "pem_private_key", pem("OPENSSH ", b64(64))],
  ["pem encrypted", "pem_private_key", pem("ENCRYPTED ", b64(64))],
  ["pem json-escaped", "pem_private_key", pem("EC ", b64(64), "EC ", "\\n")],
  [
    "pgp block",
    "pem_private_key",
    `-----BEGIN PGP ${"PRIVATE"} KEY BLOCK-----\n${b64(80)}\n-----END PGP ${"PRIVATE"} KEY BLOCK-----`,
  ],
];

describe("redactCredentials", () => {
  it.each(cases)("replaces a %s with a hash tag", (_name, kind, value) => {
    const out = redactCredentials(`before ${value} after`);
    expect(out).not.toContain(value);
    expect(out).toMatch(new RegExp(`^before \\[REDACTED:${kind}:[0-9a-f]{8}\\] after$`));
  });

  it("gives the same value the same tag, so leaks can be matched by hash", () => {
    const v = cases[0]![2];
    expect(redactCredentials(v)).toBe(redactCredentials(`${v}`));
    expect(redactCredentials(v)).toMatch(/^\[REDACTED:inngest_signkey:[0-9a-f]{8}\]$/);
  });

  it.each([
    ["header", `X-Postmark-Server-Token: ${uuid}`, "X-Postmark-Server-Token: "],
    ["lower-case header", `x-postmark-server-token: ${uuid}`, "x-postmark-server-token: "],
    ["account header", `X-Postmark-Account-Token:${uuid}`, "X-Postmark-Account-Token:"],
    ["env", `POSTMARK_API_TOKEN=${uuid.toUpperCase()}`, "POSTMARK_API_TOKEN="],
    ["lower-case config key", `postmark_server_token: "${uuid}`, `postmark_server_token: "`],
    [
      "json-escaped",
      `{\\"X-Postmark-Server-Token\\":\\"${uuid}`,
      `{\\"X-Postmark-Server-Token\\":\\"`,
    ],
    ["newline", `X-Postmark-Server-Token:\n  ${uuid}`, "X-Postmark-Server-Token:\n  "],
    [
      "wide spaces",
      `POSTMARK_SERVER_TOKEN${" ".repeat(40)}=${" ".repeat(40)}${uuid}`,
      `POSTMARK_SERVER_TOKEN${" ".repeat(40)}=${" ".repeat(40)}`,
    ],
    ["escaped newline", `"X-Postmark-Server-Token:\\n${uuid}`, `"X-Postmark-Server-Token:\\n`],
  ])("redacts a Postmark token beside its %s", (_name, text, prefix) => {
    const out = redactCredentials(text);
    expect(out.startsWith(prefix)).toBe(true);
    expect(out.slice(prefix.length)).toMatch(/^\[REDACTED:postmark_token:[0-9a-f]{8}\]$/);
  });

  it("leaves a bare UUID and other headers alone", () => {
    for (const text of [
      `run id ${uuid}`,
      `X-Postmark-Message-Id: ${uuid}`,
      `X-Request-Token: ${uuid}`,
    ]) {
      expect(redactCredentials(text)).toBe(text);
    }
  });

  it("leaves ordinary text and near-miss look-alikes alone", () => {
    const nearMisses = [
      "signkey-prod- prefix docs, sk_live_ example, AKIA alone, ghp_short",
      "task-list, risk-free, desk-sk-learn, sk-learn, scikit sk-",
      `the ${"sk"}-${alnum(31)} is one short`,
      `${"ASIA"}N markets, ${"ASIA"}${"EXAMPLEEXAMPL"} too short, ${"AKIA"}${"EXAMPLEEXAMPLEXX"}Z glued`,
      `${"sk"}_test_short ${"rk"}_test_${"x".repeat(19)} ${"xapp"}-short ${"xoxb"}-short`,
      `task${"sk"}-${alnum(40)}`,
      `${begin()}...${end()}`,
      "-----BEGIN PUBLIC KEY-----\nQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJD\n-----END PUBLIC KEY-----",
      "-----BEGIN CERTIFICATE-----\nQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJD\n-----END CERTIFICATE-----",
      "",
      "sk-",
    ];
    for (const text of nearMisses) expect(redactCredentials(text)).toBe(text);
  });
});

describe("PEM line endings and trailing whitespace", () => {
  const tag = /^\[REDACTED:pem_private_key:[0-9a-f]{8}\]/;

  it("redacts the whole body when wrapped lines carry trailing spaces and tabs", () => {
    const body = [`${b64(64)}  `, `${b64(64)}\t`, `${b64(64)} \t `, b64(20)].join("\n");
    const out = redactCredentials(`${pem("RSA ", body)}\nafter`);
    expect(out).not.toContain("QUJD");
    expect(out).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\]\nafter$/);
  });

  it("redacts an unpaired body past lines with trailing whitespace", () => {
    const text = `${begin("OPENSSH ")}\n${b64(64)}  \n${b64(64)}\t\n${b64(30)}`;
    expect(redactCredentials(text)).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/);
  });

  it("redacts a CRLF key whole, including one with spaces before the CRLF", () => {
    const crlf = pem("RSA ", [b64(64), b64(64), b64(10)].join("\r\n"), "RSA ", "\r\n");
    expect(redactCredentials(`${crlf}\r\nafter`)).toMatch(
      /^\[REDACTED:pem_private_key:[0-9a-f]{8}\]\r\nafter$/,
    );
    const spaced = pem("EC ", [`${b64(64)} `, `${b64(64)}\t`, b64(12)].join("\r\n"), "EC ", "\r\n");
    const out = redactCredentials(spaced);
    expect(out).not.toContain("QUJD");
    expect(out).toMatch(tag);
  });

  it("redacts a key wrapped with bare CRs whole and keeps the prose after it", () => {
    const bare = pem("RSA ", [b64(64), `${b64(64)} `, b64(64), b64(12)].join("\r"), "RSA ", "\r");
    const out = redactCredentials(`${bare}\rThe end of the note.\rMore prose here.`);
    expect(out).not.toContain("QUJD");
    expect(out).toMatch(
      /^\[REDACTED:pem_private_key:[0-9a-f]{8}\]\rThe end of the note\.\rMore prose here\.$/,
    );
    const unpaired = `${begin("OPENSSH ")}\r${b64(64)}\r${b64(64)}\r${b64(20)}`;
    expect(redactCredentials(unpaired)).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/);
  });

  it("redacts a JSON-escaped key whose lines end in a space before the escaped break", () => {
    const body = [`${b64(64)} `, `${b64(64)} `, b64(16)].join("\\r\\n");
    const out = redactCredentials(pem("RSA ", body, "RSA ", "\\n"));
    expect(out).not.toContain("QUJD");
    expect(out).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/);
  });

  it("still leaves prose after a key alone when its lines carry trailing spaces", () => {
    const text = `${pem("RSA ", `${b64(64)}  \n${b64(8)}`)}  \nThe end.  \nMore words here.`;
    const out = redactCredentials(text);
    expect(out).not.toContain("QUJD");
    expect(out).toContain("The end.  \nMore words here.");
  });
});

describe("PEM label agreement and bounds", () => {
  it("never pairs a BEGIN with a footer of another label", () => {
    const text = `${pem("RSA ", b64(64), "EC ")} tail text`;
    const out = redactCredentials(text);
    expect(out).not.toContain(b64(64));
    // Only the header and its base64 run go; the foreign footer and what follows stay.
    expect(out).toMatch(
      new RegExp(`^\\[REDACTED:pem_private_key:[0-9a-f]{8}\\]${end("EC ")} tail text$`),
    );
  });

  it("a stray BEGIN cannot swallow prose up to another key's footer", () => {
    const prose = "explain how a key file looks, then show the real one below.";
    const key = pem("RSA ", b64(64));
    const text = `${begin()} ${prose}\n${key}\nafter`;
    const out = redactCredentials(text);
    expect(out).toContain(`${begin()} ${prose}\n`);
    expect(out).not.toContain(b64(64));
    expect(out).toMatch(/\n\[REDACTED:pem_private_key:[0-9a-f]{8}\]\nafter$/);
  });

  it("redacts a clipped key (no footer) through its base64 run only", () => {
    const text = `${begin("OPENSSH ")}\n${b64(64)}\n${b64(30)}`;
    expect(redactCredentials(text)).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/);
    const withProse = `${begin("OPENSSH ")}\n${b64(64)} and then some prose`;
    expect(redactCredentials(withProse)).toMatch(
      /^\[REDACTED:pem_private_key:[0-9a-f]{8}\] and then some prose$/,
    );
  });

  it("never erases prose between a stray header and a same-label footer", () => {
    const text = `${begin()} is how a key file starts, and ${end()} ends it`;
    expect(redactCredentials(text)).toBe(text);
    const multi = `${begin()}\nThis is how a key file starts.\nThe body goes here.\n${end()}`;
    expect(redactCredentials(multi)).toBe(multi);
  });

  it("does not pair a footer when prose sits inside the body; only the key lines go", () => {
    const text = `${begin()}\n${b64(64)}\nnot a key line, prose.\n${end()}`;
    expect(redactCredentials(text)).toMatch(
      new RegExp(`^\\[REDACTED:pem_private_key:[0-9a-f]{8}\\]not a key line, prose\\.\\n${end()}$`),
    );
  });

  it("pairs a long key body (over 16 KiB) with its footer", () => {
    const body = Array.from({ length: 400 }, () => b64(64)).join("\n");
    const out = redactCredentials(`x ${pem("RSA ", body)} y`);
    expect(out).toMatch(/^x \[REDACTED:pem_private_key:[0-9a-f]{8}\] y$/);
  });

  it("consumes an unpaired key body past 16 KiB, and nothing after it", () => {
    const body = Array.from({ length: 400 }, () => b64(64)).join("\n");
    const out = redactCredentials(`${begin("RSA ")}\n${body} and then prose`);
    expect(out).toMatch(/^\[REDACTED:pem_private_key:[0-9a-f]{8}\] and then prose$/);
  });

  it("pairs an encrypted key with RFC 1421 header lines", () => {
    const body = `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${b64(64)}\n${b64(20)}`;
    expect(redactCredentials(`a ${pem("RSA ", body)} b`)).toMatch(
      /^a \[REDACTED:pem_private_key:[0-9a-f]{8}\] b$/,
    );
  });

  it("pairs indented and space-flattened keys", () => {
    const indented = `key: |\n  ${begin()}\n  ${b64(64)}\n  ${b64(12)}\n  ${end()}\nnext: 1`;
    expect(redactCredentials(indented)).toMatch(
      /^key: \|\n {2}\[REDACTED:pem_private_key:[0-9a-f]{8}\]\nnext: 1$/,
    );
    const flat = `KEY="${begin()} ${b64(64)} ${b64(64)} ${b64(10)} ${end()}"`;
    expect(redactCredentials(flat)).toMatch(/^KEY="\[REDACTED:pem_private_key:[0-9a-f]{8}\]"$/);
  });

  it("redacts two keys back to back", () => {
    const a = pem("", b64(64));
    const b = pem("RSA ", b64(70));
    const out = redactCredentials(`${a}\n${b}`);
    expect(out).toMatch(
      /^\[REDACTED:pem_private_key:[0-9a-f]{8}\]\n\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/,
    );
  });
});

describe("chunkTurns redaction", () => {
  const tokens = (text: string) => Math.ceil(text.length / 4);

  it("redacts before chunking, including in long turns that get sliced", () => {
    const key = cases[0]![2];
    const text = `${"x".repeat(31_990)}${key}${"y".repeat(100)}`;
    const chunks = chunkTurns([{ role: "assistant", text, started_at: 1, token_estimate: 9000 }]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.text).not.toContain(hex64);
    expect(chunks.map((c) => c.text).join("")).toContain("[REDACTED:inngest_signkey:");
  });

  it("splits a turn that crosses the 8,000-token threshold only after redaction", () => {
    // Exactly 32,000 chars (8,000 tokens) with a 20-char key; its 34-char tag pushes it over.
    const key = `${"AKIA"}${"EXAMPLEEXAMPLEXX"}`;
    const text = `${"x".repeat(31_969)} ${key} ${"y".repeat(9)}`;
    expect(text.length).toBe(32_000);
    const chunks = chunkTurns([
      { role: "user", text, started_at: 1, token_estimate: tokens(text) },
    ]);
    expect(chunks.length).toBe(2);
    expect(chunks.map((c) => c.chunk_idx)).toEqual([0, 1]);
    for (const c of chunks) {
      expect(c.text).not.toContain(key);
      expect(c.token_count).toBe(tokens(c.text));
    }
  });

  it("keeps one chunk when redaction shrinks a turn under the threshold, with a fresh token count", () => {
    const key = pem("RSA ", b64(9_000));
    const text = `${"x".repeat(25_000)}${key}`;
    expect(tokens(text)).toBeGreaterThan(8000);
    const chunks = chunkTurns([
      { role: "tool", text, started_at: 1, token_estimate: tokens(text) },
    ]);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.chunk_idx).toBe(0);
    expect(chunks[0]!.text).toMatch(/^x{25000}\[REDACTED:pem_private_key:[0-9a-f]{8}\]$/);
    expect(chunks[0]!.token_count).toBe(tokens(chunks[0]!.text));
  });

  it("ignores a stale caller estimate", () => {
    const chunks = chunkTurns([
      { role: "user", text: "small", started_at: 1, token_estimate: 99_999 },
    ]);
    expect(chunks).toEqual([
      { chunk_idx: 0, role: "user", text: "small", started_at: 1, token_count: 2 },
    ]);
  });
});
