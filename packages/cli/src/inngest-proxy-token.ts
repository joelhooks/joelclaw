import { spawnSync } from "node:child_process"

/**
 * Proxy token for read calls to the Inngest API (GraphQL, REST, UI).
 *
 * The fenced Inngest sits behind nginx, which refuses read calls that lack
 * this header. Event sends to `/e/<key>` are not fenced and must not carry it.
 * The proxy uses its own header so it never collides with Inngest's
 * `Authorization: Bearer <signing key>`.
 *
 * Token source, resolved lazily on the first read call and cached per process:
 *   1. env INNGEST_PROXY_TOKEN (non-empty)
 *   2. `secrets lease inngest_proxy_flagg_operator --ttl 1h`
 *   3. none: callers send no header and behave exactly as before the fence.
 *
 * The token value is never logged, printed or put in an error message.
 */

export const INNGEST_PROXY_TOKEN_HEADER = "X-Inngest-Proxy-Token"
export const INNGEST_PROXY_TOKEN_ENV = "INNGEST_PROXY_TOKEN"
export const INNGEST_PROXY_TOKEN_SECRET = "inngest_proxy_flagg_operator"

export type InngestProxyTokenLease = () => string | undefined

export type InngestProxyTokenSourceOptions = {
  readonly env?: () => string | undefined
  readonly lease?: InngestProxyTokenLease
}

export type InngestProxyTokenSource = {
  readonly token: () => string | undefined
  readonly headers: () => Record<string, string>
  readonly reset: () => void
}

type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: { encoding: "utf8"; timeout: number; stdio: ["ignore", "pipe", "pipe"] },
) => { status: number | null; stdout?: string | null; error?: Error }

/** Lease the operator proxy token from agent-secrets. Never throws. */
export function leaseInngestProxyToken(spawn: SpawnSyncLike = spawnSync as unknown as SpawnSyncLike): string | undefined {
  try {
    const result = spawn("secrets", ["lease", INNGEST_PROXY_TOKEN_SECRET, "--ttl", "1h"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (result.error || result.status !== 0) return undefined
    const token = (result.stdout ?? "").trim()
    if (!token || /\s/u.test(token) || token.startsWith("{") || token.startsWith("[")) return undefined
    return token
  } catch {
    return undefined
  }
}

export function createInngestProxyTokenSource(options: InngestProxyTokenSourceOptions = {}): InngestProxyTokenSource {
  const readEnv = options.env ?? (() => process.env[INNGEST_PROXY_TOKEN_ENV])
  const lease = options.lease ?? (() => leaseInngestProxyToken())
  let cached: { value: string | undefined } | null = null

  const token = (): string | undefined => {
    if (cached) return cached.value
    let value: string | undefined
    const fromEnv = readEnv()?.trim()
    if (fromEnv) {
      value = fromEnv
    } else {
      try {
        value = lease()?.trim() || undefined
      } catch {
        value = undefined
      }
    }
    cached = { value }
    return value
  }

  return {
    token,
    headers: () => {
      const value = token()
      return value ? { [INNGEST_PROXY_TOKEN_HEADER]: value } : {}
    },
    reset: () => {
      cached = null
    },
  }
}

let defaultSource = createInngestProxyTokenSource()

/** Headers to merge into every read call to the Inngest base URL. `{}` when no token. */
export function inngestReadHeaders(): Record<string, string> {
  return defaultSource.headers()
}

/** True when a proxy token was resolved for this process (never exposes the value). */
export function hasInngestProxyToken(): boolean {
  return defaultSource.token() !== undefined
}

/**
 * A clear, token-free error message for a proxy refusal, or null when the
 * status is not an auth refusal.
 */
export function describeInngestProxyAuthFailure(status: number): string | null {
  if (status !== 401 && status !== 403) return null
  const sent = hasInngestProxyToken()
  return [
    `Inngest proxy refused the read call (HTTP ${status}).`,
    sent
      ? "A proxy token was sent but rejected; it may be stale or wrong."
      : "No proxy token was available.",
    `Fix: set ${INNGEST_PROXY_TOKEN_ENV}, or ask Lockjaw for the ${INNGEST_PROXY_TOKEN_SECRET} secret.`,
  ].join(" ")
}

export class InngestProxyAuthError extends Error {
  readonly _tag = "InngestProxyAuthError"
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = "InngestProxyAuthError"
  }
}

/** Throw an InngestProxyAuthError when the response is a proxy refusal. */
export function assertInngestProxyAuthorized(response: { status: number }): void {
  const message = describeInngestProxyAuthFailure(response.status)
  if (message) throw new InngestProxyAuthError(response.status, message)
}

export const __inngestProxyTokenTestUtils = {
  setSource(source: InngestProxyTokenSource) {
    defaultSource = source
  },
  resetDefault() {
    defaultSource = createInngestProxyTokenSource()
  },
}
