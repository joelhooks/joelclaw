import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { EMAIL_RETIRED_CODE, EMAIL_SUBCOMMANDS, emailRetiredResponse } from "./email"

const CLI = join(import.meta.dir, "..", "cli.ts")

function runCli(args: string[]) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, CLI, ...args],
    cwd: join(import.meta.dir, "..", ".."),
    env: { ...process.env, NO_COLOR: "1" },
  })
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

describe("joelclaw email (retired)", () => {
  test("email inbox returns EMAIL_RETIRED with a non-zero exit through the real CLI", () => {
    const result = runCli(["email", "inbox", "-q", "is:open", "-n", "5"])
    const envelope = JSON.parse(result.stdout)

    expect(result.exitCode).not.toBe(0)
    expect(envelope.ok).toBe(false)
    expect(envelope.command).toBe("joelclaw email inbox")
    expect(envelope.error.code).toBe(EMAIL_RETIRED_CODE)
    expect(envelope.error.message).toContain("front-desk MCP")
    expect(envelope.next_actions).toEqual([expect.objectContaining({ command: "front-desk MCP" })])
  })

  test("email read with its old flags still reaches the retirement answer", () => {
    const result = runCli(["email", "read", "--id", "cnv_123", "--refresh"])
    const envelope = JSON.parse(result.stdout)

    expect(result.exitCode).not.toBe(0)
    expect(envelope.error.code).toBe(EMAIL_RETIRED_CODE)
  })

  test("every subcommand name produces the retirement envelope", () => {
    expect([...EMAIL_SUBCOMMANDS]).toEqual(["inboxes", "inbox", "read", "archive", "archive-ids", "archive-bulk"])
    for (const sub of EMAIL_SUBCOMMANDS) {
      const envelope = JSON.parse(emailRetiredResponse(sub))
      expect(envelope.ok).toBe(false)
      expect(envelope.command).toBe(`joelclaw email ${sub}`)
      expect(envelope.error.code).toBe(EMAIL_RETIRED_CODE)
    }
  })

  test("the retired command no longer touches Front or leases its token", () => {
    const source = readFileSync(join(import.meta.dir, "email.ts"), "utf8")
    expect(source).not.toContain("front_api_token")
    expect(source).not.toContain("api2.frontapp.com")
    expect(source).not.toMatch(/secrets lease/)
  })
})
