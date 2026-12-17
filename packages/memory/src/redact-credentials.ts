import { createHash } from "node:crypto";

/**
 * Credential shapes the session index must never hold (sec 2026-12-17: the index held 99 live-shaped
 * credentials readable by any agent with session search). Each match becomes
 * `[REDACTED:<kind>:<sha256 prefix 8>]`, so chunks stay searchable and a leaked value can still be matched
 * by hash against custody. Derived index only: transcripts are never rewritten.
 */
const SHAPES: ReadonlyArray<readonly [kind: string, pattern: RegExp]> = [
  ["inngest_signkey", /signkey-(?:prod|test|branch)-[0-9a-f]{64}/g],
  ["stripe_secret", /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/g],
  ["stripe_whsec", /\bwhsec_[0-9A-Za-z+/=]{20,}/g],
  ["github_token", /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{36,}/g],
  ["github_pat", /\bgithub_pat_[A-Za-z0-9_]{50,}/g],
  ["aws_access_key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["slack_token", /\bxox[bpas]-[0-9A-Za-z-]{20,}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{30,}/g],
  ["openai_key", /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{30,}/g],
  ["planetscale", /\bpscale_(?:pw|tkn|oauth)_[A-Za-z0-9_-]{20,}/g],
  ["tailscale_key", /\btskey-[a-z]+-[A-Za-z0-9-]{20,}/g],
  [
    "pem_private_key",
    /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]{40,}?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g,
  ],
];

/** Postmark server tokens are bare UUIDs, so only a UUID right after a Postmark token name counts. */
const POSTMARK =
  /((?:X-Postmark-Server-Token|POSTMARK_(?:SERVER_|API_)?TOKEN|postmark_server_token)["']?\s*[:=]\s*["']?)([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;

const tag = (kind: string, value: string): string =>
  `[REDACTED:${kind}:${createHash("sha256").update(value).digest("hex").slice(0, 8)}]`;

export function redactCredentials(text: string): string {
  let out = text;
  for (const [kind, pattern] of SHAPES) {
    out = out.replace(pattern, (value) => tag(kind, value));
  }
  return out.replace(POSTMARK, (_whole, prefix: string, value: string) => `${prefix}${tag("postmark_token", value)}`);
}
