import { describe, expect, it } from "vitest";
import { redactCredentials } from "../src/redact-credentials";

/**
 * Linear-time guard. The old lazy PEM regex rescanned the rest of the text from every unmatched
 * BEGIN: 512 KiB of stray markers took 1.3 s, so a 32 MiB line would take over an hour.
 * 64 MiB here runs in well under a second on a dev box; the bound leaves room for a loaded host.
 */
const MiB = 1024 * 1024;
const BOUND_MS = 15_000;

/** Whole copies of `unit`, at least `chars` long, so no unit is cut into a new shape. */
function fill(unit: string, chars: number): string {
  return unit.repeat(Math.ceil(chars / unit.length));
}

describe("redactCredentials performance", () => {
  it(`redacts 64 MiB of adversarial text, with one 32 MiB line, in under ${BOUND_MS} ms`, () => {
    // One 32 MiB line of stray BEGIN markers and every near-miss prefix, no newline anywhere.
    const line = fill(
      `-----BEGIN ${"PRIVATE"} KEY----- sk-short sk_live_ rk_test_ AKIA ASIA ghp_x github_pat_ xoxb- xapp- tskey-a- whsec_ pscale_pw_ signkey-prod- X-Postmark-Server-Token: nope -----BEGIN `,
      32 * MiB,
    );
    // 32 MiB of short lines: runs one char short of each threshold, a BEGIN with a body one short of
    // the minimum, and a footer with a foreign label. A few real-shaped fakes prove it still redacts.
    const lines = fill(
      `sk-${"a".repeat(31)} ghp_${"b".repeat(35)} -----BEGIN RSA ${"PRIVATE"} KEY-----\n${"Q".repeat(38)} -----END EC ${"PRIVATE"} KEY----- signkey-prod-${"0".repeat(63)}\n` +
        `-----BEGIN ${"PRIVATE"} KEY-----\nProc-Type: 4,ENCRYPTED\n  ${"Q".repeat(39)} word ${"R".repeat(39)}\\n -----END ${"PRIVATE"} KEY----- X-Postmark-Server-Token:${" ".repeat(70)}nope\n`,
      32 * MiB,
    );
    const fake = `${"AKIA"}${"EXAMPLEEXAMPLEXX"}`;
    const text = `${line}\n${lines}\n${fake}\n`;
    expect(text.length).toBeGreaterThanOrEqual(64 * MiB);

    const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    const out = redactCredentials(text);
    const ms = performance.now() - started;
    const rssAfter = process.memoryUsage().rss;
    console.log(
      JSON.stringify({
        redact_perf: {
          chars: text.length,
          ms: Math.round(ms),
          rss_before_mib: Math.round(rssBefore / MiB),
          rss_after_mib: Math.round(rssAfter / MiB),
        },
      }),
    );

    expect(ms).toBeLessThan(BOUND_MS);
    expect(out.startsWith(line)).toBe(true);
    expect(out).not.toContain(fake);
    expect(out.endsWith("]\n")).toBe(true);
    expect(out.length).toBe(
      text.length - fake.length + "[REDACTED:aws_access_key:00000000]".length,
    );
  }, 120_000);
});
