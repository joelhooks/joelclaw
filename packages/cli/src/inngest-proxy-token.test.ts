import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"

process.env.INNGEST_EVENT_KEY = process.env.INNGEST_EVENT_KEY ?? "test-event-key"

const {
  __inngestProxyTokenTestUtils,
  createInngestProxyTokenSource,
  describeInngestProxyAuthFailure,
  INNGEST_PROXY_TOKEN_HEADER,
  leaseInngestProxyToken,
} = await import("./inngest-proxy-token")
const { Inngest } = await import("./inngest")

const TOKEN = "proxy-token-value-0123456789abcdef"
const originalFetch = globalThis.fetch

type Call = { url: string; headers: Record<string, string> }

function captureFetch(calls: Call[], respond: (url: string) => Response) {
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
    calls.push({ url, headers })
    return respond(url)
  }) as typeof fetch
}

const runInngest = <A>(f: (i: Inngest) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const inngest = yield* Inngest
      return yield* f(inngest)
    }).pipe(Effect.provide(Inngest.Default)) as Effect.Effect<A, unknown>,
  )

const headerKey = INNGEST_PROXY_TOKEN_HEADER.toLowerCase()

beforeEach(() => {
  __inngestProxyTokenTestUtils.setSource(createInngestProxyTokenSource({
    env: () => TOKEN,
    lease: () => {
      throw new Error("lease must not run when env is set")
    },
  }))
})

afterEach(() => {
  globalThis.fetch = originalFetch
  __inngestProxyTokenTestUtils.resetDefault()
})

describe("token source", () => {
  test("env wins and lease is not called", () => {
    let leases = 0
    const source = createInngestProxyTokenSource({ env: () => " tok-env ", lease: () => { leases++; return "x" } })
    expect(source.headers()).toEqual({ [INNGEST_PROXY_TOKEN_HEADER]: "tok-env" })
    expect(leases).toBe(0)
  })

  test("falls back to lease once and caches per process", () => {
    let leases = 0
    const source = createInngestProxyTokenSource({ env: () => "", lease: () => { leases++; return "tok-lease" } })
    expect(source.token()).toBe("tok-lease")
    expect(source.token()).toBe("tok-lease")
    expect(leases).toBe(1)
  })

  test("lease failure yields no header and never throws", () => {
    const source = createInngestProxyTokenSource({
      env: () => undefined,
      lease: () => {
        throw new Error("no daemon")
      },
    })
    expect(source.headers()).toEqual({})
  })

  test("leaseInngestProxyToken handles non-zero exit, spawn errors and good output", () => {
    expect(leaseInngestProxyToken(() => ({ status: 1, stdout: "" }))).toBeUndefined()
    expect(leaseInngestProxyToken(() => ({ status: null, error: new Error("ENOENT") }))).toBeUndefined()
    expect(leaseInngestProxyToken(() => { throw new Error("boom") })).toBeUndefined()
    expect(leaseInngestProxyToken(() => ({ status: 0, stdout: '{"error":"unknown secret"}' }))).toBeUndefined()
    let args: readonly string[] = []
    expect(leaseInngestProxyToken((_cmd, a) => { args = a; return { status: 0, stdout: `${TOKEN}\n` } })).toBe(TOKEN)
    expect(args).toEqual(["lease", "inngest_proxy_flagg_operator", "--ttl", "1h"])
  })
})

describe("Inngest client headers", () => {
  test("gql read call carries the proxy header when env is set", async () => {
    const calls: Call[] = []
    captureFetch(calls, () => Response.json({ data: { functions: [] } }))

    await runInngest((i) => i.functions())

    expect(calls).toHaveLength(1)
    expect(new URL(calls[0]!.url).pathname).toBe("/v0/gql")
    expect(calls[0]!.headers[headerKey]).toBe(TOKEN)
    expect(calls[0]!.headers["content-type"]).toBe("application/json")
  })

  test("event send to /e/ never carries the proxy header", async () => {
    const calls: Call[] = []
    captureFetch(calls, () => Response.json({ ids: ["1"], status: 200 }))

    await runInngest((i) => i.send("test/event", { a: 1 }))

    expect(calls).toHaveLength(1)
    expect(new URL(calls[0]!.url).pathname).toStartWith("/e/")
    expect(calls[0]!.headers[headerKey]).toBeUndefined()
  })

  test("no token and failed lease: no header, no throw", async () => {
    __inngestProxyTokenTestUtils.setSource(createInngestProxyTokenSource({
      env: () => undefined,
      lease: () => leaseInngestProxyToken(() => ({ status: 1, stdout: "", stderr: "unknown secret" } as never)),
    }))
    const calls: Call[] = []
    captureFetch(calls, () => Response.json({ data: { functions: [] } }))

    await runInngest((i) => i.functions())

    expect(calls).toHaveLength(1)
    expect(calls[0]!.headers[headerKey]).toBeUndefined()
  })

  test("401 gives a fix-naming error that never contains the token", async () => {
    captureFetch([], () => new Response(`<html>401 ${TOKEN}</html>`, { status: 401 }))

    const error = await runInngest((i) => i.functions()).then(
      () => null,
      (e: unknown) => e,
    )

    const text = `${String(error)} ${JSON.stringify(error)} ${(error as { message?: string })?.message ?? ""}`
    expect(text).toContain("INNGEST_PROXY_TOKEN")
    expect(text).toContain("inngest_proxy_flagg_operator")
    expect(text).not.toContain(TOKEN)
  })

  test("describeInngestProxyAuthFailure ignores non-auth statuses", () => {
    expect(describeInngestProxyAuthFailure(500)).toBeNull()
    expect(describeInngestProxyAuthFailure(401)).not.toContain(TOKEN)
  })
})
