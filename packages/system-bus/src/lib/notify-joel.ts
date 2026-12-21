import { execFile } from "node:child_process";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export type NotifyJoelInput = {
  kind: "ask" | "update" | "link" | "needs_joel";
  message: string;
  links?: string[];
  source: string;
  runId?: string;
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

export async function notifyJoel(
  input: NotifyJoelInput,
  execute = run,
  state = join(homedir(), ".local/state/joelclaw/wiki-notices"),
): Promise<void> {
  const wiki = input.source === "wiki-edition-build";
  const sender = wiki ? "joelclaw/wiki-notices" : process.env.RATKING_NAME;
  if (!sender || sender === "off") throw new Error("Joel notice not sent: no sender");
  const args = [
    join(homedir(), "Code/joelhooks/dark-wizard/scripts/message-shitrat.mjs"),
    "--as", sender, "--kind", input.kind,
    ...(input.links ?? []).flatMap((link) => ["--link", link]),
    redactJoelMessage(input.message),
  ];

  // Inngest can replay a failed step or lose its result after dispatch. One attempt
  // per build run unless the CLI explicitly confirms a safe retry.
  if (wiki) {
    if (!input.runId || !/^[a-z0-9_-]{1,128}$/i.test(input.runId)) {
      throw new Error("Joel notice not sent: missing build run ID");
    }
    await mkdir(state, { recursive: true, mode: 0o700 });
    try {
      await writeFile(join(state, input.runId), "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        throw new Error("Joel notice already attempted for this run; check Messages");
      }
      throw error;
    }
  }
  const { code, stdout } = await execute(args);
  let receipt: unknown;
  try {
    receipt = JSON.parse(stdout);
  } catch {
    receipt = null;
  }
  if (receipt && typeof receipt === "object" && "status" in receipt && "ok" in receipt) {
    if (code === 0 && receipt.ok === true && receipt.status === "delivered" &&
        "guid" in receipt && typeof receipt.guid === "string" && receipt.guid.trim()) return;
    if (code === 1 && receipt.ok === false && receipt.status === "not sent") {
      if (wiki && input.runId && "safeToRetry" in receipt && receipt.safeToRetry === true) {
        await unlink(join(state, input.runId));
      }
      throw new Error("Joel notice not sent");
    }
  }
  throw new Error("Joel notice delivery unknown; check Messages before retrying");
}
