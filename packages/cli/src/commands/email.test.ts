import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { EMAIL_ARCHIVE_RETIRED_CODE, RETIRED_ARCHIVE_SUBCOMMANDS } from "./email"

const CLI = join(import.meta.dir, "..", "cli.ts")

// A sandbox where `secrets` always refuses, so inbox/read run their real
// handler but stop at the token lease: no real lease, no Front call. Seeing the
// stub's stderr proves the parser accepted the flags and the handler ran.
const sandbox = mkdtempSync(join(tmpdir(), "joelclaw-email-test-"))
const stubBin = join(sandbox, "bin")
const cacheDir = join(sandbox, "cache")
mkdirSync(stubBin, { recursive: true })
mkdirSync(cacheDir, { recursive: true })
writeFileSync(join(stubBin, "secrets"), "#!/bin/sh\necho 'test stub: lease refused' >&2\nexit 1\n")
chmodSync(join(stubBin, "secrets"), 0o755)

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

function runCli(args: string[]) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, CLI, ...args],
    cwd: join(import.meta.dir, "..", ".."),
    env: {
      PATH: `${stubBin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: sandbox,
      JOELCLAW_EMAIL_CACHE_DIR: cacheDir,
      NO_COLOR: "1",
      TERM: "dumb",
    },
  })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const PARSER_ERROR = /Received unknown argument|InvalidValue|Missing argument|is not a valid/

describe("joelclaw email: real CLI parser", () => {
  test("root `email` lists inboxes, inbox and read, and marks archive retired", () => {
    const result = runCli(["email"])
    const envelope = JSON.parse(result.stdout)

    expect(result.exitCode).toBe(0)
    expect(envelope.ok).toBe(true)
    const names = envelope.result.commands.map((c: { name: string }) => c.name)
    expect(names).toEqual(["inboxes", "inbox", "read", "archive | archive-ids | archive-bulk"])
    expect(envelope.result.commands[3].description).toContain("Private-inbox archiving is no longer available from the CLI")
    expect(result.stdout).not.toMatch(/joelclaw email archive/)
  })

  test("`email inboxes` parses and reaches its handler", () => {
    const result = runCli(["email", "inboxes"])
    expect(`${result.stdout}${result.stderr}`).not.toMatch(PARSER_ERROR)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("test stub: lease refused")
  })

  test("`email inbox` accepts all its flags and reaches its handler", () => {
    const result = runCli([
      "email", "inbox",
      "-q", "is:open", "-n", "5",
      "--from", "someone@example.com",
      "--before", "2026-01-01", "--after", "2025-01-01",
      "--page-token", "tok",
    ])
    expect(`${result.stdout}${result.stderr}`).not.toMatch(PARSER_ERROR)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("test stub: lease refused")
  })

  test("`email read` accepts all its flags and reaches its handler", () => {
    const result = runCli(["email", "read", "--id", "cnv_test_missing", "--refresh", "--cache-ttl-minutes", "5"])
    expect(`${result.stdout}${result.stderr}`).not.toMatch(PARSER_ERROR)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("test stub: lease refused")
  })

  const archiveInvocations: Record<(typeof RETIRED_ARCHIVE_SUBCOMMANDS)[number], string[]> = {
    archive: ["email", "archive", "--id", "cnv_123"],
    "archive-ids": ["email", "archive-ids", "--ids", "cnv_a,cnv_b"],
    "archive-bulk": ["email", "archive-bulk", "-q", "is:open from:x@example.com", "--limit", "10", "--confirm"],
  }

  for (const sub of RETIRED_ARCHIVE_SUBCOMMANDS) {
    test(`\`email ${sub}\` with its old flags exits 1 with EMAIL_ARCHIVE_RETIRED`, () => {
      const result = runCli(archiveInvocations[sub])
      const envelope = JSON.parse(result.stdout)

      expect(result.exitCode).toBe(1)
      expect(envelope.ok).toBe(false)
      expect(envelope.command).toBe(`joelclaw email ${sub}`)
      expect(envelope.error.code).toBe(EMAIL_ARCHIVE_RETIRED_CODE)
      expect(envelope.error.message).toContain("Private-inbox archiving is no longer available from the CLI")
      expect(envelope.error.message).toContain("shared-inbox work goes through the front-desk MCP")
      // Never steer private archiving to front-desk: it has no private-inbox access.
      expect(`${envelope.error.message} ${envelope.fix}`).not.toMatch(/archive (private|it|them)[^.]*front-desk/i)
      expect(result.stderr).not.toContain("secrets lease")
    })
  }

  test("`email archive <id>` positional form also gets the retirement answer", () => {
    const result = runCli(["email", "archive", "cnv_123"])
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stdout).error.code).toBe(EMAIL_ARCHIVE_RETIRED_CODE)
  })
})
