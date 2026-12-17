import { describe, expect, it } from "vitest";
import { chunkTurns } from "../src/chunking";
import { redactCredentials } from "../src/redact-credentials";

// Fixtures are assembled at runtime so no credential-shaped literal sits in the repo.
const hex64 = "0123456789abcdef".repeat(4);
const alnum = (n: number) => "Ab3".repeat(Math.ceil(n / 3)).slice(0, n);
const uuid = "3f2a9c1e-7b4d-4e8f-9a1c-0d2e3f4a5b6c";

const cases: Array<[kind: string, value: string]> = [
  ["inngest_signkey", `signkey-${"prod"}-${hex64}`],
  ["stripe_secret", `${"sk"}_live_${alnum(24)}`],
  ["stripe_whsec", `${"whsec"}_${alnum(32)}`],
  ["github_token", `${"ghp"}_${alnum(36)}`],
  ["github_pat", `${"github"}_pat_${alnum(60)}`],
  ["aws_access_key", `${"AKIA"}${"ABCDEFGHIJKLMNOP"}`],
  ["slack_token", `${"xoxb"}-${alnum(30)}`],
  ["anthropic_key", `${"sk"}-ant-${alnum(40)}`],
  ["openai_key", `${"sk"}-proj-${alnum(40)}`],
  ["planetscale", `${"pscale"}_pw_${alnum(32)}`],
  ["tailscale_key", `${"tskey"}-auth-${alnum(30)}`],
  [
    "pem_private_key",
    `-----BEGIN ${"PRIVATE"} KEY-----\n${alnum(64)}\n-----END ${"PRIVATE"} KEY-----`,
  ],
];

describe("redactCredentials", () => {
  it.each(cases)("replaces a %s with a hash tag", (kind, value) => {
    const out = redactCredentials(`before ${value} after`);
    expect(out).not.toContain(value);
    expect(out).toMatch(new RegExp(`before \\[REDACTED:${kind}:[0-9a-f]{8}\\] after`));
  });

  it("gives the same value the same tag, so leaks can be matched by hash", () => {
    const v = cases[0][1];
    expect(redactCredentials(v)).toBe(redactCredentials(`${v}`));
  });

  it("redacts a Postmark token only beside its header name", () => {
    expect(redactCredentials(`X-Postmark-Server-Token: ${uuid}`)).toMatch(
      /^X-Postmark-Server-Token: \[REDACTED:postmark_token:[0-9a-f]{8}\]$/,
    );
    expect(redactCredentials(`run id ${uuid}`)).toBe(`run id ${uuid}`);
  });

  it("leaves ordinary text and short look-alikes alone", () => {
    const text = "signkey-prod- prefix docs, sk_live_ example, AKIA alone, ghp_short";
    expect(redactCredentials(text)).toBe(text);
  });
});

describe("chunkTurns redaction", () => {
  it("redacts before chunking, including in long turns that get sliced", () => {
    const key = cases[0][1];
    const text = `${"x".repeat(31_990)}${key}${"y".repeat(100)}`;
    const chunks = chunkTurns([{ role: "assistant", text, started_at: 1, token_estimate: 9000 }]);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.text).not.toContain(hex64);
    expect(chunks.map((c) => c.text).join("")).toContain("[REDACTED:inngest_signkey:");
  });
});
