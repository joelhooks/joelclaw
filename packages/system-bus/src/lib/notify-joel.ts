import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export type NotifyJoelInput = {
  kind: "ask" | "update" | "link" | "needs_joel";
  message: string;
  links?: string[];
  source: string;
};

type Result = { code: number | null; stdout: string };
function run(args: string[]): Promise<Result> {
  return new Promise((resolve) => {
    execFile("node", args, { timeout: 95_000, encoding: "utf8" }, (error, stdout) => {
      resolve({ code: !error ? 0 : typeof error.code === "number" ? error.code : null, stdout });
    });
  });
}

/** Keep actionable basenames, not machine names or directory layouts. */
export function redactJoelMessage(message: string): string {
  const basenames: string[] = [];
  const redactPath = (path: string): string => {
    const parts = path
      .replace(/[.,;:!?)\]]+$/u, "")
      .split(/[\\/]/u)
      .filter(Boolean);
    basenames.push(parts.at(-1) ?? "[path]");
    const punctuation = path.match(/[.,;:!?)\]]+$/u)?.[0] ?? "";
    return `\uE000${basenames.length - 1}\uE001${punctuation}`;
  };
  return message
    .replace(/https?:\/\/[^\s<>"'`]+/giu, "[address]")
    .replace(
      /(["'`])((?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\n]*?)\1/giu,
      (_, _quote: string, path: string) => redactPath(path),
    )
    .replace(/(?<![\w/])(?:[a-z]:[\\/]|\\\\|~?\/|\.{1,2}\/)[^\s<>"'`]+/giu, redactPath)
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, "[address]")
    .replace(/\[?[\da-f]*:[\da-f:]+(?:%[\w.-]+)?\]?/giu, (candidate) =>
      isIP(candidate.replace(/^\[|\]$/gu, "")) ? "[address]" : candidate,
    )
    .replace(/(?<![\w/.-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}\b/giu, "[host]")
    .replace(/\b(host(?:name)?[=: ]+|ssh\s+)(?:[\w.-]+@)?[\w.-]+/giu, "$1[host]")
    .replace(/\bon\s+[\w.-]+\s+(failed|unreachable|refused)\b/giu, "on [host] $1")
    .replace(/[\w.-]+:(?=\uE000)/gu, "[host]:")
    .replace(/\uE000(\d+)\uE001/gu, (_, index: string) => basenames[Number(index)] ?? "[path]")
    .replace(/`/gu, "")
    .split("")
    .filter(
      (char) =>
        char === "\n" || char === "\t" || (char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
    )
    .join("")
    .slice(0, 1_500);
}

export async function notifyJoel(input: NotifyJoelInput, execute = run): Promise<void> {
  const sender = process.env.RATKING_NAME;
  if (!sender || sender === "off") throw new Error("Joel notice not sent: no sender");
  const args = [
    join(homedir(), "Code/joelhooks/dark-wizard/scripts/message-shitrat.mjs"),
    "--as",
    sender,
    "--kind",
    input.kind,
    ...(input.links ?? []).flatMap((link) => ["--link", link]),
    redactJoelMessage(input.message),
  ];
  const { code, stdout } = await execute(args);
  let receipt: unknown;
  try {
    receipt = JSON.parse(stdout);
  } catch {
    receipt = null;
  }
  if (receipt && typeof receipt === "object" && "status" in receipt && "ok" in receipt) {
    if (
      code === 0 &&
      receipt.ok === true &&
      receipt.status === "delivered" &&
      "guid" in receipt &&
      typeof receipt.guid === "string" &&
      receipt.guid.trim()
    )
      return;
    if (code === 1 && receipt.ok === false && receipt.status === "not sent") {
      throw new Error("Joel notice not sent");
    }
  }
  throw new Error("Joel notice delivery unknown; check Messages before retrying");
}
