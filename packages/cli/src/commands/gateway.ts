import { execSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { Args, Command, Options } from "@effect/cli"
import { redisConnectionOptions, resolveRedisEndpoint } from "@joelclaw/queue/src/redis-endpoint"
import { Console, Effect } from "effect"
import { executeCapabilityCommand } from "../capabilities/runtime"
import { type NextAction, respond, respondError } from "../response"
import { gatewayBehaviorCmd } from "./gateway-behavior"
import {
  collectGatewayDoctor,
  type GatewayLiveProbeReceipt,
  writeGatewayRestartMarker,
} from "./gateway-doctor"

const SESSIONS_SET = "joelclaw:gateway:sessions"
const GATEWAY_HEALTH_MUTED_CHANNELS_KEY = "gateway:health:muted-channels"
const GATEWAY_HEALTH_MUTE_REASONS_KEY = "gateway:health:mute-reasons"

type OptionalText = { _tag: "Some"; value: string } | { _tag: "None" }

// ── Helpers ──────────────────────────────────────────────────────────

function gatewayRedisConnectionOptions() {
  return redisConnectionOptions(resolveRedisEndpoint(process.env, (env) => ({
    host: env.REDIS_HOST ?? "localhost",
    port: parseInt(env.REDIS_PORT ?? "6379", 10),
  })))
}

function makeRedis() {
  return Effect.tryPromise({
    try: async () => {
      const Redis = (await import("ioredis")).default
      const redis = new Redis({
        ...gatewayRedisConnectionOptions(),
        lazyConnect: true,
        connectTimeout: 3000,
        commandTimeout: 5000,
      })
      await redis.connect()
      return redis
    },
    catch: (e) => new Error(`Redis connection failed: ${e}`),
  })
}

function parseOptionalText(value: OptionalText): string | undefined {
  if (value._tag !== "Some") return undefined
  const normalized = value.value.trim()
  return normalized.length > 0 ? normalized : undefined
}

function normalizeChannelId(channel: string): string | null {
  const normalized = channel.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function parseStringArrayJson(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const values: string[] = []
    for (const item of parsed) {
      if (typeof item !== "string") continue
      const normalized = normalizeChannelId(item)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      values.push(normalized)
    }
    return values
  } catch {
    return []
  }
}

function parseStringMapJson(raw: string | null): Record<string, string> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const map: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") continue
      const normalizedKey = normalizeChannelId(key)
      const reason = value.trim()
      if (!normalizedKey || reason.length === 0) continue
      map[normalizedKey] = reason
    }
    return map
  } catch {
    return {}
  }
}

function sortChannels(channels: string[]): string[] {
  return [...channels].sort((a, b) => a.localeCompare(b))
}

function buildKnownIssuesPayload(
  mutedChannels: string[],
  muteReasons: Record<string, string>,
) {
  const sortedChannels = sortChannels(mutedChannels)
  return {
    count: sortedChannels.length,
    mutedChannels: sortedChannels,
    issues: sortedChannels.map((channel) => ({
      channel,
      reason: muteReasons[channel] ?? null,
    })),
  }
}

async function loadMutedChannelState(redis: { mget: (...keys: string[]) => Promise<(string | null)[]> }) {
  const [mutedRaw, reasonsRaw] = await redis.mget(
    GATEWAY_HEALTH_MUTED_CHANNELS_KEY,
    GATEWAY_HEALTH_MUTE_REASONS_KEY,
  )
  return {
    mutedChannels: parseStringArrayJson(mutedRaw),
    muteReasons: parseStringMapJson(reasonsRaw),
  }
}

async function persistMutedChannelState(
  redis: { set: (key: string, value: string) => Promise<unknown> },
  mutedChannels: string[],
  muteReasons: Record<string, string>,
) {
  await redis.set(GATEWAY_HEALTH_MUTED_CHANNELS_KEY, JSON.stringify(sortChannels(mutedChannels)))
  await redis.set(GATEWAY_HEALTH_MUTE_REASONS_KEY, JSON.stringify(muteReasons))
}

// ── gateway status ──────────────────────────────────────────────────

/** Check if a PID is alive (POSIX kill -0) */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const GATEWAY_WS_PORT_FILE = "/tmp/joelclaw/gateway.ws.port"

type GatewayHealthCapability = {
  key?: string
  reason?: string
}

type GatewayHealthSnapshot = {
  ok?: boolean
  available?: boolean
  healthy?: boolean
  checkedAt?: string
  mode?: "normal" | "redis_degraded"
  degradedCapabilities?: GatewayHealthCapability[]
  reason?: string
  since?: string
  reconnectAttempts?: number
  components?: Record<string, unknown>
  status?: {
    sessionId?: string
    uptimeMs?: number
    pid?: number
    queueDepth?: number
    context?: Record<string, unknown>
    sessionPressure?: Record<string, unknown>
    supersession?: Record<string, unknown>
    channels?: Record<string, unknown>
    channelHealth?: Record<string, unknown>
    operatorTracing?: Record<string, unknown>
    callbackTracing?: Record<string, unknown>
    guardrails?: Record<string, unknown>
  }
}

function readGatewayWsPort(): number | null {
  if (!existsSync(GATEWAY_WS_PORT_FILE)) return null
  try {
    const raw = readFileSync(GATEWAY_WS_PORT_FILE, "utf-8").trim()
    const port = Number.parseInt(raw, 10)
    return Number.isFinite(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

async function readGatewayHealthSnapshot(): Promise<(GatewayHealthSnapshot & { wsPort: number }) | null> {
  const wsPort = readGatewayWsPort()
  if (!wsPort) return null

  try {
    const response = await fetch(`http://127.0.0.1:${wsPort}/health`, {
      signal: AbortSignal.timeout(2500),
    })
    const raw = await response.text()
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw) as GatewayHealthSnapshot
    return { ...parsed, wsPort }
  } catch {
    return null
  }
}

async function inspectGatewayRedisStatus(): Promise<{
  connected: boolean
  activeSessions: Array<{ id: string; pending: number; alive: boolean }>
  pruned: string[]
  legacyQueuePending: number | null
  error?: string
}> {
  let redis:
    | {
        connect: () => Promise<unknown>
        ping: () => Promise<string>
        smembers: (key: string) => Promise<string[]>
        srem: (key: string, member: string) => Promise<unknown>
        del: (key: string) => Promise<unknown>
        llen: (key: string) => Promise<number>
        quit: () => Promise<unknown>
      }
    | undefined

  try {
    const Redis = (await import("ioredis")).default
    redis = new Redis({
      ...gatewayRedisConnectionOptions(),
      lazyConnect: true,
      connectTimeout: 3000,
      commandTimeout: 5000,
    })
    await redis.connect()

    const pong = await redis.ping()
    const sessions = await redis.smembers(SESSIONS_SET)

    const deadSessions: string[] = []
    const aliveSessions: string[] = []
    for (const session of sessions) {
      const pidMatch = session.match(/^pid-(\d+)$/)
      if (!pidMatch) {
        aliveSessions.push(session)
        continue
      }

      const pid = parseInt(pidMatch[1], 10)
      if (isPidAlive(pid)) {
        aliveSessions.push(session)
      } else {
        deadSessions.push(session)
      }
    }

    if (deadSessions.length > 0) {
      for (const session of deadSessions) {
        await redis.srem(SESSIONS_SET, session)
        await redis.del(`joelclaw:events:${session}`)
      }
    }

    const activeSessions: Array<{ id: string; pending: number; alive: boolean }> = []
    for (const session of aliveSessions) {
      const pending = await redis.llen(`joelclaw:events:${session}`)
      activeSessions.push({ id: session, pending, alive: true })
    }

    const legacyQueuePending = await redis.llen("joelclaw:events:main")

    return {
      connected: pong === "PONG",
      activeSessions,
      pruned: deadSessions,
      legacyQueuePending,
    }
  } catch (error) {
    return {
      connected: false,
      activeSessions: [],
      pruned: [],
      legacyQueuePending: null,
      error: String(error),
    }
  } finally {
    try {
      await redis?.quit()
    } catch {
      // swallow
    }
  }
}

const gatewayStatus = Command.make("status", {}, () =>
  Effect.gen(function* () {
    const daemonHealth = yield* Effect.promise(() => readGatewayHealthSnapshot())
    const redisStatus = yield* Effect.promise(() => inspectGatewayRedisStatus())

    const mode = daemonHealth?.mode ?? (redisStatus.connected ? "normal" : "redis_degraded")
    const degradedCapabilities = (daemonHealth?.degradedCapabilities ?? [])
      .filter((cap): cap is { key: string; reason?: string } => typeof cap?.key === "string")
      .map((cap) => ({ key: cap.key, reason: cap.reason ?? null }))

    const daemonSessionId = typeof daemonHealth?.status?.sessionId === "string"
      ? daemonHealth.status.sessionId
      : "gateway"
    const daemonQueueDepth = typeof daemonHealth?.status?.queueDepth === "number"
      ? daemonHealth.status.queueDepth
      : 0
    const sessionPressureHealth = typeof daemonHealth?.status?.sessionPressure?.health === "string"
      ? daemonHealth.status.sessionPressure.health
      : undefined
    const channelHealthOverall = typeof daemonHealth?.status?.channelHealth?.overall === "string"
      ? daemonHealth.status.channelHealth.overall
      : undefined
    const manualRepairNextActions = (() => {
      const healingChannels = typeof daemonHealth?.status?.channelHealth?.healing?.channels === "object"
        && daemonHealth.status.channelHealth.healing.channels !== null
        ? daemonHealth.status.channelHealth.healing.channels as Record<string, Record<string, unknown>>
        : {}

      return Object.entries(healingChannels)
        .flatMap(([channel, value]) => {
          const required = value.manualRepairRequired === true
            || (value.policy === "manual" && value.status === "degraded")
          if (!required || !Array.isArray(value.manualRepairCommands)) return []
          return value.manualRepairCommands
            .filter((command): command is string => typeof command === "string" && command.trim().length > 0)
            .map((command) => ({
              command,
              description: `Manual repair step for ${channel}`,
            }))
        })
        .filter((action, index, all) => all.findIndex((candidate) => candidate.command === action.command) === index)
        .slice(0, 3)
    })()

    const activeSessions = redisStatus.activeSessions.length > 0
      ? redisStatus.activeSessions
      : daemonHealth
        ? [{ id: daemonSessionId, pending: daemonQueueDepth, alive: daemonHealth.available !== false }]
        : []

    const totalPending = activeSessions.reduce((sum, session) => sum + (session.pending ?? 0), 0)
    const daemonReachable = Boolean(daemonHealth)
    const available = daemonHealth?.available ?? (daemonReachable || redisStatus.connected || activeSessions.length > 0)
    const healthy = daemonHealth?.healthy ?? (redisStatus.connected && daemonReachable)

    const nextActions: NextAction[] = [
      { command: "joelclaw gateway events", description: "Peek at pending events" },
      {
        command: "joelclaw gateway push --type <type>",
        description: "Push an event to all sessions",
        params: {
          type: { description: "Event type", default: "test", enum: ["test", "cron.heartbeat", "test.gateway-e2e"] },
        },
      },
      { command: "joelclaw gateway drain", description: "Clear all event queues" },
    ]

    if (mode === "redis_degraded") {
      nextActions.unshift(
        { command: "joelclaw gateway diagnose", description: "See which capabilities are degraded and why" },
        { command: "joelclaw gateway review", description: "Inspect recent gateway session behavior while Redis is degraded" },
      )
    }

    if (sessionPressureHealth && sessionPressureHealth !== "ok") {
      nextActions.unshift(
        { command: "joelclaw gateway diagnose", description: "Inspect session-pressure diagnostics and alert state" },
        { command: "joelclaw gateway review", description: "Review recent gateway turns if pressure stays elevated" },
      )
    }

    if (channelHealthOverall === "degraded") {
      nextActions.unshift(
        { command: "joelclaw gateway diagnose", description: "Inspect channel-health transitions, muted known issues, and last alert state" },
        { command: "joelclaw gateway known-issues", description: "Check whether a degraded channel is intentionally muted" },
        ...manualRepairNextActions,
      )
    }

    yield* Console.log(respond(
      "gateway status",
      {
        available,
        healthy,
        mode,
        redis: redisStatus.connected ? "connected" : "degraded",
        degradedCapabilities,
        reason: daemonHealth?.reason ?? (redisStatus.connected ? "redis_connected" : "redis_unreachable"),
        since: daemonHealth?.since ?? null,
        reconnectAttempts: daemonHealth?.reconnectAttempts ?? null,
        activeSessions,
        totalPending,
        ...(redisStatus.pruned.length > 0 ? { pruned: redisStatus.pruned } : {}),
        legacyQueuePending: redisStatus.legacyQueuePending,
        daemon: {
          reachable: Boolean(daemonHealth),
          wsPort: daemonHealth?.wsPort ?? readGatewayWsPort(),
          checkedAt: daemonHealth?.checkedAt ?? null,
          pid: daemonHealth?.status?.pid ?? null,
          sessionId: daemonHealth?.status?.sessionId ?? null,
          uptimeMs: daemonHealth?.status?.uptimeMs ?? null,
        },
        ...(daemonHealth?.components ? { components: daemonHealth.components } : {}),
        ...(daemonHealth?.status?.context ? { context: daemonHealth.status.context } : {}),
        ...(daemonHealth?.status?.sessionPressure ? { sessionPressure: daemonHealth.status.sessionPressure } : {}),
        ...(daemonHealth?.status?.supersession ? { supersession: daemonHealth.status.supersession } : {}),
        ...(daemonHealth?.status?.channels ? { channels: daemonHealth.status.channels } : {}),
        ...(daemonHealth?.status?.channelHealth ? { channelHealth: daemonHealth.status.channelHealth } : {}),
        ...(daemonHealth?.status?.operatorTracing ? { operatorTracing: daemonHealth.status.operatorTracing } : {}),
        ...(daemonHealth?.status?.callbackTracing ? { callbackTracing: daemonHealth.status.callbackTracing } : {}),
        ...(daemonHealth?.status?.guardrails ? { guardrails: daemonHealth.status.guardrails } : {}),
        ...(redisStatus.error ? { redisError: redisStatus.error } : {}),
      },
      nextActions,
      available,
    ))
  })
).pipe(Command.withDescription("Daemon availability, runtime mode, session pressure, and Redis health"))

// ── gateway events ──────────────────────────────────────────────────

const gatewayEvents = Command.make("events", {}, () =>
  Effect.gen(function* () {
    const redis = yield* makeRedis()
    const sessions = yield* Effect.tryPromise({
      try: () => redis.smembers(SESSIONS_SET),
      catch: (e) => new Error(`${e}`),
    })

    const allEvents = yield* Effect.tryPromise({
      try: async () => {
        const result: Array<{ session: string; events: any[] }> = []
        for (const s of sessions) {
          const raw = await redis.lrange(`joelclaw:events:${s}`, 0, -1)
          const events = raw.reverse().map((r: string) => {
            try { return JSON.parse(r) } catch { return { raw: r } }
          })
          if (events.length > 0) result.push({ session: s, events })
        }
        const legacyRaw = await redis.lrange("joelclaw:events:main", 0, -1)
        if (legacyRaw.length > 0) {
          const events = legacyRaw.reverse().map((r: string) => {
            try { return JSON.parse(r) } catch { return { raw: r } }
          })
          result.push({ session: "main (legacy)", events })
        }
        return result
      },
      catch: (e) => new Error(`${e}`),
    })
    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    const totalCount = allEvents.reduce((sum, s) => sum + s.events.length, 0)

    yield* Console.log(respond(
      "gateway events",
      {
        totalCount,
        sessions: allEvents.map(s => ({
          session: s.session,
          count: s.events.length,
          events: s.events.map((e: any) => ({
            id: e.id, type: e.type, source: e.source,
            ts: e.ts ? new Date(e.ts).toISOString() : undefined,
            payload: e.payload,
          })),
        })),
      },
      [
        { command: "joelclaw gateway drain", description: "Clear all events" },
        {
          command: "joelclaw gateway push --type <type>",
          description: "Push a test event",
          params: {
            type: { description: "Event type", value: "test", enum: ["test", "cron.heartbeat", "test.gateway-e2e"] },
          },
        },
      ],
      true
    ))
  })
).pipe(Command.withDescription("Peek at all pending events per session"))

// ── gateway push ────────────────────────────────────────────────────

const pushType = Options.text("type").pipe(
  Options.withDescription("Event type (e.g. 'test', 'cron.heartbeat')"),
  Options.withDefault("test.manual"),
)

const pushPayload = Options.text("payload").pipe(
  Options.withDescription("JSON payload"),
  Options.withDefault("{}"),
)

const gatewayPush = Command.make("push", { type: pushType, payload: pushPayload }, ({ type, payload }) =>
  Effect.gen(function* () {
    const redis = yield* makeRedis()

    let parsedPayload: Record<string, unknown> = {}
    try {
      parsedPayload = JSON.parse(payload)
    } catch {
      yield* Console.log(respondError(
        "gateway push",
        "Invalid JSON payload",
        "INVALID_JSON",
        "Check your --payload value is valid JSON",
        [{ command: "joelclaw gateway push --type <type> --payload <payload>", description: "Retry with valid JSON payload" }],
      ))
      yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })
      return
    }

    const event = {
      id: crypto.randomUUID(),
      type,
      source: "cli",
      payload: parsedPayload,
      ts: Date.now(),
    }

    const json = JSON.stringify(event)
    const notification = JSON.stringify({ eventId: event.id, type: event.type })

    // Fan out to all active sessions (same logic as pushGatewayEvent)
    const sessions = yield* Effect.tryPromise({
      try: () => redis.smembers(SESSIONS_SET),
      catch: (e) => new Error(`${e}`),
    })

    yield* Effect.tryPromise({
      try: async () => {
        if (sessions.length === 0) {
          await redis.lpush("joelclaw:events:main", json)
          await redis.publish("joelclaw:notify:main", notification)
        } else {
          for (const s of sessions) {
            await redis.lpush(`joelclaw:events:${s}`, json)
            await redis.publish(`joelclaw:notify:${s}`, notification)
          }
        }
      },
      catch: (e) => new Error(`${e}`),
    })

    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    yield* Console.log(respond(
      "gateway push",
      {
        pushed: event,
        deliveredTo: sessions.length > 0 ? sessions : ["main (legacy)"],
      },
      [
        { command: "joelclaw gateway events", description: "See all pending events" },
        { command: "joelclaw gateway status", description: "Check gateway status" },
      ],
      true
    ))
  })
).pipe(Command.withDescription("Push event to all gateway sessions"))

// ── gateway drain ───────────────────────────────────────────────────

const gatewayDrain = Command.make("drain", {}, () =>
  Effect.gen(function* () {
    const redis = yield* makeRedis()
    const sessions = yield* Effect.tryPromise({
      try: () => redis.smembers(SESSIONS_SET),
      catch: (e) => new Error(`${e}`),
    })
    const { total, legacyDrained } = yield* Effect.tryPromise({
      try: async () => {
        let t = 0
        for (const s of sessions) {
          const len = await redis.llen(`joelclaw:events:${s}`)
          if (len > 0) { await redis.del(`joelclaw:events:${s}`); t += len }
        }
        const lLen = await redis.llen("joelclaw:events:main")
        if (lLen > 0) { await redis.del("joelclaw:events:main"); t += lLen }
        return { total: t, legacyDrained: lLen }
      },
      catch: (e) => new Error(`${e}`),
    })
    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    yield* Console.log(respond(
      "gateway drain",
      { drained: total, sessions: sessions.length, legacyDrained },
      [
        { command: "joelclaw gateway status", description: "Verify queues are empty" },
      ],
      true
    ))
  })
).pipe(Command.withDescription("Clear all event queues"))

// ── gateway test ────────────────────────────────────────────────────

const gatewayTest = Command.make("test", {}, () =>
  Effect.gen(function* () {
    const redis = yield* makeRedis()
    const sessions = yield* Effect.tryPromise({
      try: () => redis.smembers(SESSIONS_SET),
      catch: (e) => new Error(`${e}`),
    })

    const event = {
      id: crypto.randomUUID(),
      type: "test.gateway-e2e",
      source: "cli",
      payload: { test: true, ts: new Date().toISOString() },
      ts: Date.now(),
    }

    const json = JSON.stringify(event)
    const notification = JSON.stringify({ eventId: event.id, type: event.type })

    yield* Effect.tryPromise({
      try: async () => {
        if (sessions.length === 0) {
          await redis.lpush("joelclaw:events:main", json)
          await redis.publish("joelclaw:notify:main", notification)
        } else {
          for (const s of sessions) {
            await redis.lpush(`joelclaw:events:${s}`, json)
            await redis.publish(`joelclaw:notify:${s}`, notification)
          }
        }
      },
      catch: (e) => new Error(`${e}`),
    })

    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    yield* Console.log(respond(
      "gateway test",
      {
        pushed: event,
        deliveredTo: sessions.length > 0 ? sessions : ["main (legacy)"],
        note: "If the pi gateway extension is running, it should drain this event and inject it into the session.",
      },
      [
        { command: "joelclaw gateway events", description: "Check if event was drained" },
        { command: "joelclaw gateway status", description: "Full gateway status" },
      ],
      true
    ))
  })
).pipe(Command.withDescription("Push test event and verify delivery"))

// ── gateway known-issues / mute / unmute ───────────────────────────

const muteReason = Options.text("reason").pipe(
  Options.withDescription("Optional reason for muting this channel"),
  Options.optional,
)

const channelRestart = Options.boolean("restart").pipe(
  Options.withDefault(false),
  Options.withDescription("Restart gateway after changing channel config"),
)

const channelForce = Options.boolean("force").pipe(
  Options.withDefault(false),
  Options.withDescription("Required when disabling high-risk operator channels like telegram"),
)

const channelArg = Args.text({ name: "channel" }).pipe(
  Args.withDescription("Gateway channel: telegram, discord, imessage, or slack"),
)

const optionalChannelArg = Args.text({ name: "channel" }).pipe(
  Args.withDescription("Optional gateway channel filter"),
  Args.optional,
)

type GatewayChannelName = "telegram" | "discord" | "imessage" | "slack"

type GatewayChannelAssignment = {
  variable: string
  enabled: string
  disabled: string
}

type GatewayChannelConfig = {
  channel: GatewayChannelName
  label: string
  disableRisk: "low" | "medium" | "high"
  assignments: GatewayChannelAssignment[]
}

const GATEWAY_CHANNEL_NAMES: GatewayChannelName[] = ["telegram", "discord", "imessage", "slack"]

const GATEWAY_CHANNEL_CONFIGS: Record<GatewayChannelName, GatewayChannelConfig> = {
  telegram: {
    channel: "telegram",
    label: "Telegram",
    disableRisk: "high",
    assignments: [
      {
        variable: "TELEGRAM_BOT_TOKEN",
        enabled: 'export TELEGRAM_BOT_TOKEN="$(lease_secret_or_empty telegram_bot_token)"',
        disabled: 'export TELEGRAM_BOT_TOKEN=""',
      },
      {
        variable: "TELEGRAM_USER_ID",
        enabled: 'export TELEGRAM_USER_ID="7718912466"',
        disabled: 'export TELEGRAM_USER_ID=""',
      },
    ],
  },
  discord: {
    channel: "discord",
    label: "Discord",
    disableRisk: "low",
    assignments: [
      {
        variable: "DISCORD_BOT_TOKEN",
        enabled: 'export DISCORD_BOT_TOKEN="$(lease_secret_or_empty discord_bot_token)"',
        disabled: 'export DISCORD_BOT_TOKEN=""',
      },
      {
        variable: "DISCORD_ALLOWED_USER_ID",
        enabled: 'export DISCORD_ALLOWED_USER_ID="$(lease_secret_or_empty discord_allowed_user_id)"',
        disabled: 'export DISCORD_ALLOWED_USER_ID=""',
      },
      {
        variable: "DISCORD_APPLICATION_ID",
        enabled: 'export DISCORD_APPLICATION_ID="$(lease_secret_or_empty discord_application_id)"',
        disabled: 'export DISCORD_APPLICATION_ID=""',
      },
      {
        variable: "DISCORD_PUBLIC_KEY",
        enabled: 'export DISCORD_PUBLIC_KEY="$(lease_secret_or_empty discord_public_key)"',
        disabled: 'export DISCORD_PUBLIC_KEY=""',
      },
    ],
  },
  imessage: {
    channel: "imessage",
    label: "iMessage",
    disableRisk: "medium",
    assignments: [
      {
        variable: "IMESSAGE_ALLOWED_SENDER",
        enabled: 'export IMESSAGE_ALLOWED_SENDER="$(lease_secret_or_empty imessage_allowed_sender)"',
        disabled: 'export IMESSAGE_ALLOWED_SENDER=""',
      },
    ],
  },
  slack: {
    channel: "slack",
    label: "Slack",
    disableRisk: "medium",
    assignments: [
      {
        variable: "SLACK_BOT_TOKEN",
        enabled: 'SLACK_BOT_TOKEN="$(lease_secret_or_empty slack_bot_token)"',
        disabled: 'SLACK_BOT_TOKEN=""',
      },
      {
        variable: "SLACK_USER_TOKEN",
        enabled: 'export SLACK_USER_TOKEN="$(lease_secret_or_empty slack_user_token)"',
        disabled: 'export SLACK_USER_TOKEN=""',
      },
      {
        variable: "SLACK_ALLOWED_USER_ID",
        enabled: 'export SLACK_ALLOWED_USER_ID="$(slack_user_id_from_token "$SLACK_USER_TOKEN")"',
        disabled: 'export SLACK_ALLOWED_USER_ID=""',
      },
      {
        variable: "SLACK_DEFAULT_CHANNEL_ID",
        enabled: 'export SLACK_DEFAULT_CHANNEL_ID="$(slack_dm_channel_from_bot "$SLACK_BOT_TOKEN" "$SLACK_ALLOWED_USER_ID")"',
        disabled: 'export SLACK_DEFAULT_CHANNEL_ID=""',
      },
    ],
  },
}

function gatewayChannelNextActions(channel?: GatewayChannelName): NextAction[] {
  const channelParam = channel ? { value: channel, required: true } : { enum: GATEWAY_CHANNEL_NAMES, required: true }
  return [
    { command: "joelclaw gateway channel list", description: "List gateway channel config and live status" },
    {
      command: "joelclaw gateway channel disable <channel> [--restart]",
      description: "Disable a gateway channel in runtime config",
      params: { channel: channelParam, restart: { default: "false", description: "Restart after config change" } },
    },
    {
      command: "joelclaw gateway channel enable <channel> [--restart]",
      description: "Enable a gateway channel in runtime config",
      params: { channel: channelParam, restart: { default: "false", description: "Restart after config change" } },
    },
    { command: "joelclaw gateway status", description: "Verify live channel health" },
  ]
}

function resolveGatewayChannel(channel: string): GatewayChannelConfig | null {
  const normalized = normalizeChannelId(channel)
  if (!normalized || !GATEWAY_CHANNEL_NAMES.includes(normalized as GatewayChannelName)) return null
  return GATEWAY_CHANNEL_CONFIGS[normalized as GatewayChannelName]
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function assignmentLineRegex(variable: string): RegExp {
  return new RegExp(`^\\s*(?:export\\s+)?${escapeRegex(variable)}=.*$`, "m")
}

function readGatewayStartScript(): string {
  if (!existsSync(GATEWAY_START_SCRIPT_PATH)) {
    throw new Error(`Gateway start script not found: ${GATEWAY_START_SCRIPT_PATH}`)
  }
  return readFileSync(GATEWAY_START_SCRIPT_PATH, "utf-8")
}

function assignmentValue(content: string, variable: string): string | null {
  const match = content.match(assignmentLineRegex(variable))
  if (!match) return null
  const line = match[0].trim()
  const index = line.indexOf("=")
  return index >= 0 ? line.slice(index + 1).trim() : null
}

function assignmentSource(value: string | null): "missing" | "blank" | "secret" | "derived" | "literal" {
  if (value === null) return "missing"
  if (value === "" || value === '""' || value === "''") return "blank"
  if (value.includes("lease_secret_or_empty")) return "secret"
  if (value.includes("$(") || value.includes("$")) return "derived"
  return "literal"
}

function gatewayChannelScriptState(config: GatewayChannelConfig, content: string) {
  const variables = config.assignments.map((assignment) => {
    const value = assignmentValue(content, assignment.variable)
    const source = assignmentSource(value)
    return {
      name: assignment.variable,
      present: value !== null,
      configured: source !== "missing" && source !== "blank",
      source,
    }
  })
  const missing = variables.filter((variable) => !variable.present).map((variable) => variable.name)
  const configuredCount = variables.filter((variable) => variable.configured).length
  const state = missing.length > 0
    ? "partial"
    : configuredCount === 0
      ? "disabled"
      : configuredCount === variables.length
        ? "enabled"
        : "partial"
  return { state, variables, missing }
}

function gatewayChannelLiveState(channel: GatewayChannelName, health: (GatewayHealthSnapshot & { wsPort: number }) | null) {
  const status = health?.status ?? {}
  const channels = typeof status.channels === "object" && status.channels !== null
    ? status.channels as Record<string, unknown>
    : {}
  const channelHealth = typeof status.channelHealth === "object" && status.channelHealth !== null
    ? status.channelHealth as Record<string, unknown>
    : {}
  const entries = typeof channelHealth.entries === "object" && channelHealth.entries !== null
    ? channelHealth.entries as Record<string, unknown>
    : {}
  return {
    component: health?.components?.[channel] ?? null,
    channel: channels[channel] ?? null,
    health: entries[channel] ?? null,
  }
}

async function waitForGatewayHealthSnapshot(timeoutMs = 30_000): Promise<(GatewayHealthSnapshot & { wsPort: number }) | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await readGatewayHealthSnapshot()
    if (snapshot) return snapshot
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  return readGatewayHealthSnapshot()
}

function gatewayChannelSummary(content: string, health: (GatewayHealthSnapshot & { wsPort: number }) | null) {
  return GATEWAY_CHANNEL_NAMES.map((channel) => {
    const config = GATEWAY_CHANNEL_CONFIGS[channel]
    return {
      channel,
      label: config.label,
      disableRisk: config.disableRisk,
      script: gatewayChannelScriptState(config, content),
      live: gatewayChannelLiveState(channel, health),
    }
  })
}

function applyGatewayChannelScriptState(config: GatewayChannelConfig, mode: "enable" | "disable") {
  const before = readGatewayStartScript()
  let after = before
  const missing: string[] = []
  const changedVariables: string[] = []

  for (const assignment of config.assignments) {
    const pattern = assignmentLineRegex(assignment.variable)
    if (!pattern.test(after)) {
      missing.push(assignment.variable)
      continue
    }
    const replacement = mode === "enable" ? assignment.enabled : assignment.disabled
    const previous = after.match(pattern)?.[0] ?? ""
    after = after.replace(pattern, () => replacement)
    if (previous !== replacement) changedVariables.push(assignment.variable)
  }

  if (missing.length > 0) {
    throw new Error(`Missing expected gateway env assignment(s): ${missing.join(", ")}`)
  }

  const changed = before !== after
  let backupPath: string | null = null
  if (changed) {
    const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
    backupPath = `/tmp/joelclaw/gateway-start.sh.${mode}-${config.channel}.${timestamp}`
    writeFileSync(backupPath, before)
    writeFileSync(GATEWAY_START_SCRIPT_PATH, after)
  }

  return {
    changed,
    changedVariables,
    backupPath,
    state: gatewayChannelScriptState(config, after),
  }
}

function restartGatewayFromChannelCommand(): { ok: boolean; result?: unknown; error?: string; raw?: string } {
  try {
    const raw = execSync("joelclaw gateway restart", { encoding: "utf-8", timeout: 45_000 })
    try {
      const parsed = JSON.parse(raw) as { ok?: boolean; result?: unknown }
      return { ok: parsed.ok === true, result: parsed.result, raw }
    } catch {
      return { ok: true, raw }
    }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

const gatewayChannelList = Command.make("list", {}, () =>
  Effect.gen(function* () {
    const content = readGatewayStartScript()
    const health = yield* Effect.promise(() => readGatewayHealthSnapshot())
    yield* Console.log(respond(
      "gateway channel list",
      {
        scriptPath: GATEWAY_START_SCRIPT_PATH,
        channels: gatewayChannelSummary(content, health),
      },
      gatewayChannelNextActions(),
      true,
    ))
  }),
).pipe(Command.withDescription("List gateway channel config and live status"))

const gatewayChannelStatus = Command.make(
  "status",
  { channel: optionalChannelArg },
  ({ channel }) =>
    Effect.gen(function* () {
      const requested = parseOptionalText(channel as OptionalText)
      const config = requested ? resolveGatewayChannel(requested) : null
      if (requested && !config) {
        yield* Console.log(respondError(
          "gateway channel status",
          `Unknown gateway channel: ${requested}`,
          "INVALID_CHANNEL",
          "Use one of: telegram, discord, imessage, slack.",
          gatewayChannelNextActions(),
        ))
        return
      }

      const content = readGatewayStartScript()
      const health = yield* Effect.promise(() => readGatewayHealthSnapshot())
      const channels = gatewayChannelSummary(content, health)
      yield* Console.log(respond(
        "gateway channel status",
        {
          scriptPath: GATEWAY_START_SCRIPT_PATH,
          channels: config ? channels.filter((entry) => entry.channel === config.channel) : channels,
        },
        gatewayChannelNextActions(config?.channel),
        true,
      ))
    }),
).pipe(Command.withDescription("Show gateway channel config and live status"))

const gatewayChannelDisable = Command.make(
  "disable",
  { channel: channelArg, restart: channelRestart, force: channelForce },
  ({ channel, restart, force }) =>
    Effect.gen(function* () {
      const config = resolveGatewayChannel(channel)
      if (!config) {
        yield* Console.log(respondError(
          "gateway channel disable",
          `Unknown gateway channel: ${channel}`,
          "INVALID_CHANNEL",
          "Use one of: telegram, discord, imessage, slack.",
          gatewayChannelNextActions(),
        ))
        return
      }

      if (config.disableRisk === "high" && !force) {
        yield* Console.log(respondError(
          "gateway channel disable",
          `${config.label} is a high-risk operator channel; refusing to disable without --force.`,
          "CONFIRMATION_REQUIRED",
          `Retry with \`joelclaw gateway channel disable ${config.channel} --force\` if you really want that channel down.`,
          [
            {
              command: "joelclaw gateway channel disable <channel> --force [--restart]",
              description: "Disable high-risk channel after explicit confirmation",
              params: {
                channel: { value: config.channel, required: true },
                restart: { default: "false", description: "Restart after config change" },
              },
            },
            ...gatewayChannelNextActions(config.channel),
          ],
        ))
        return
      }

      const applied = applyGatewayChannelScriptState(config, "disable")
      const restartResult = restart ? restartGatewayFromChannelCommand() : null
      const health = yield* Effect.promise(() => restart ? waitForGatewayHealthSnapshot() : readGatewayHealthSnapshot())

      yield* Console.log(respond(
        "gateway channel disable",
        {
          channel: config.channel,
          label: config.label,
          mode: "disabled",
          scriptPath: GATEWAY_START_SCRIPT_PATH,
          changed: applied.changed,
          changedVariables: applied.changedVariables,
          backupPath: applied.backupPath,
          script: applied.state,
          restart: restartResult,
          live: gatewayChannelLiveState(config.channel, health),
        },
        restart
          ? gatewayChannelNextActions(config.channel)
          : [
            { command: "joelclaw gateway restart", description: "Apply the channel config change" },
            ...gatewayChannelNextActions(config.channel),
          ],
        true,
      ))
    }),
).pipe(Command.withDescription("Disable a gateway channel in runtime config"))

const gatewayChannelEnable = Command.make(
  "enable",
  { channel: channelArg, restart: channelRestart },
  ({ channel, restart }) =>
    Effect.gen(function* () {
      const config = resolveGatewayChannel(channel)
      if (!config) {
        yield* Console.log(respondError(
          "gateway channel enable",
          `Unknown gateway channel: ${channel}`,
          "INVALID_CHANNEL",
          "Use one of: telegram, discord, imessage, slack.",
          gatewayChannelNextActions(),
        ))
        return
      }

      const applied = applyGatewayChannelScriptState(config, "enable")
      const restartResult = restart ? restartGatewayFromChannelCommand() : null
      const health = yield* Effect.promise(() => restart ? waitForGatewayHealthSnapshot() : readGatewayHealthSnapshot())

      yield* Console.log(respond(
        "gateway channel enable",
        {
          channel: config.channel,
          label: config.label,
          mode: "enabled",
          scriptPath: GATEWAY_START_SCRIPT_PATH,
          changed: applied.changed,
          changedVariables: applied.changedVariables,
          backupPath: applied.backupPath,
          script: applied.state,
          restart: restartResult,
          live: gatewayChannelLiveState(config.channel, health),
        },
        restart
          ? gatewayChannelNextActions(config.channel)
          : [
            { command: "joelclaw gateway restart", description: "Apply the channel config change" },
            ...gatewayChannelNextActions(config.channel),
          ],
        true,
      ))
    }),
).pipe(Command.withDescription("Enable a gateway channel in runtime config"))

const gatewayChannelCmd = Command.make("channel", {}, () =>
  Effect.gen(function* () {
    const content = readGatewayStartScript()
    const health = yield* Effect.promise(() => readGatewayHealthSnapshot())
    yield* Console.log(respond(
      "gateway channel",
      {
        description: "Enable/disable gateway channels without hand-editing the private launch script.",
        scriptPath: GATEWAY_START_SCRIPT_PATH,
        channels: gatewayChannelSummary(content, health),
        subcommands: {
          list: "joelclaw gateway channel list — list configured and live channel state",
          status: "joelclaw gateway channel status [channel] — show one/all channel states",
          disable: "joelclaw gateway channel disable <channel> [--restart] — blank channel env and optionally restart",
          enable: "joelclaw gateway channel enable <channel> [--restart] — restore channel env and optionally restart",
        },
      },
      gatewayChannelNextActions(),
      true,
    ))
  }),
).pipe(
  Command.withDescription("Enable/disable gateway channels"),
  Command.withSubcommands([
    gatewayChannelList,
    gatewayChannelStatus,
    gatewayChannelDisable,
    gatewayChannelEnable,
  ]),
)

const gatewayKnownIssues = Command.make("known-issues", {}, () =>
  Effect.gen(function* () {
    const redis = yield* makeRedis()
    const { mutedChannels, muteReasons } = yield* Effect.tryPromise({
      try: () => loadMutedChannelState(redis),
      catch: (e) => new Error(`${e}`),
    })
    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    yield* Console.log(respond(
      "gateway known-issues",
      {
        ...buildKnownIssuesPayload(mutedChannels, muteReasons),
        keys: {
          mutedChannels: GATEWAY_HEALTH_MUTED_CHANNELS_KEY,
          muteReasons: GATEWAY_HEALTH_MUTE_REASONS_KEY,
        },
      },
      [
        {
          command: "joelclaw gateway mute <channel> [--reason <reason>]",
          description: "Mute a noisy/degraded channel",
          params: {
            channel: { description: "Channel ID (e.g. imessage)", required: true },
            reason: { description: "Optional known-issue context" },
          },
        },
        {
          command: "joelclaw gateway unmute <channel>",
          description: "Remove a channel from known issues",
          params: {
            channel: { description: "Channel ID (e.g. imessage)", required: true },
          },
        },
      ],
      true,
    ))
  })
).pipe(Command.withDescription("List muted channel health alerts (known issues)"))

const gatewayMute = Command.make(
  "mute",
  {
    channel: Args.text({ name: "channel" }).pipe(
      Args.withDescription("Channel ID to mute (e.g. imessage)"),
    ),
    reason: muteReason,
  },
  ({ channel, reason }) =>
    Effect.gen(function* () {
      const normalizedChannel = normalizeChannelId(channel)
      if (!normalizedChannel) {
        yield* Console.log(respondError(
          "gateway mute",
          "Channel must be a non-empty string",
          "INVALID_CHANNEL",
          "Provide a channel ID like `imessage` or `telegram`.",
          [
            {
              command: "joelclaw gateway mute <channel> [--reason <reason>]",
              description: "Retry with a valid channel ID",
              params: {
                channel: { description: "Channel ID", required: true },
                reason: { description: "Optional reason" },
              },
            },
            { command: "joelclaw gateway known-issues", description: "Inspect current muted channels" },
          ],
        ))
        return
      }

      const redis = yield* makeRedis()
      const { mutedChannels, muteReasons } = yield* Effect.tryPromise({
        try: () => loadMutedChannelState(redis),
        catch: (e) => new Error(`${e}`),
      })

      const reasonText = parseOptionalText(reason)
      const nextMutedChannels = sortChannels([...new Set([...mutedChannels, normalizedChannel])])
      const nextMuteReasons = { ...muteReasons }
      if (reasonText) {
        nextMuteReasons[normalizedChannel] = reasonText
      }

      yield* Effect.tryPromise({
        try: () => persistMutedChannelState(redis, nextMutedChannels, nextMuteReasons),
        catch: (e) => new Error(`${e}`),
      })
      yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

      yield* Console.log(respond(
        "gateway mute",
        {
          channel: normalizedChannel,
          muted: true,
          reason: nextMuteReasons[normalizedChannel] ?? null,
          ...buildKnownIssuesPayload(nextMutedChannels, nextMuteReasons),
        },
        [
          { command: "joelclaw gateway known-issues", description: "List all muted channels with reasons" },
          {
            command: "joelclaw gateway unmute <channel>",
            description: "Unmute this channel when issue is resolved",
            params: { channel: { value: normalizedChannel, required: true } },
          },
        ],
        true,
      ))
    }),
).pipe(Command.withDescription("Mute a channel from triggering gateway health alerts"))

const gatewayUnmute = Command.make(
  "unmute",
  {
    channel: Args.text({ name: "channel" }).pipe(
      Args.withDescription("Channel ID to unmute"),
    ),
  },
  ({ channel }) =>
    Effect.gen(function* () {
      const normalizedChannel = normalizeChannelId(channel)
      if (!normalizedChannel) {
        yield* Console.log(respondError(
          "gateway unmute",
          "Channel must be a non-empty string",
          "INVALID_CHANNEL",
          "Provide a channel ID like `imessage` or `telegram`.",
          [
            {
              command: "joelclaw gateway unmute <channel>",
              description: "Retry with a valid channel ID",
              params: { channel: { description: "Channel ID", required: true } },
            },
            { command: "joelclaw gateway known-issues", description: "Inspect current muted channels" },
          ],
        ))
        return
      }

      const redis = yield* makeRedis()
      const { mutedChannels, muteReasons } = yield* Effect.tryPromise({
        try: () => loadMutedChannelState(redis),
        catch: (e) => new Error(`${e}`),
      })

      const wasMuted = mutedChannels.includes(normalizedChannel)
      const nextMutedChannels = mutedChannels.filter((value) => value !== normalizedChannel)
      const nextMuteReasons = { ...muteReasons }
      delete nextMuteReasons[normalizedChannel]

      yield* Effect.tryPromise({
        try: () => persistMutedChannelState(redis, nextMutedChannels, nextMuteReasons),
        catch: (e) => new Error(`${e}`),
      })
      yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

      yield* Console.log(respond(
        "gateway unmute",
        {
          channel: normalizedChannel,
          unmuted: wasMuted,
          ...buildKnownIssuesPayload(nextMutedChannels, nextMuteReasons),
        },
        [
          { command: "joelclaw gateway known-issues", description: "List muted channels" },
          {
            command: "joelclaw gateway mute <channel> [--reason <reason>]",
            description: "Mute a channel again if needed",
            params: {
              channel: { value: normalizedChannel, required: true },
              reason: { description: "Optional reason" },
            },
          },
        ],
        true,
      ))
    }),
).pipe(Command.withDescription("Remove a channel from muted health alerts"))

// ── gateway doctor ──────────────────────────────────────────────────

const gatewayDoctorLive = Options.boolean("live").pipe(
  Options.withDefault(false),
  Options.withDescription("Send a real notify probe and require a Telegram platformMessageId"),
)

type GatewayDoctorNotifySendResult = { readonly eventId: string }
type GatewayDoctorNotifyWaitResult = GatewayLiveProbeReceipt

async function runGatewayDoctorLiveProbe(): Promise<GatewayLiveProbeReceipt> {
  const eventId = crypto.randomUUID()
  const source = "cli/gateway-doctor"
  const sendResult = await Effect.runPromise(
    executeCapabilityCommand<GatewayDoctorNotifySendResult>({
      capability: "notify",
      subcommand: "send",
      args: {
        message: `Gateway doctor live delivery probe · ${new Date().toISOString()}`,
        channel: "gateway",
        priority: "high",
        source,
        kind: "ask",
        context: { probe: "gateway-doctor", proof: "telegram-platform-message-id" },
        telegramOnly: false,
        eventId,
      },
    }),
  )
  const receipt = await Effect.runPromise(
    executeCapabilityCommand<GatewayDoctorNotifyWaitResult>({
      capability: "notify",
      subcommand: "wait",
      args: { eventId: sendResult.eventId, source, timeoutSeconds: 30 },
    }),
  )
  return { ...receipt, eventId: sendResult.eventId }
}

const gatewayDoctor = Command.make("doctor", { live: gatewayDoctorLive }, ({ live }) =>
  Effect.gen(function* () {
    const report = yield* Effect.promise(() => collectGatewayDoctor(
      { live },
      live ? { liveProbe: runGatewayDoctorLiveProbe } : {},
    ))
    const remediation = report.stages
      .filter((stage) => stage.status === "FAIL")
      .flatMap((stage) => stage.remediation)
      .filter((command, index, all) => all.indexOf(command) === index)
    const nextActions: NextAction[] = remediation.length > 0
      ? remediation.map((command) => ({ command, description: "Repair a failed gateway doctor stage" }))
      : live
        ? [{ command: "joelclaw gateway status", description: "Inspect detailed gateway state" }]
        : [{ command: "joelclaw gateway doctor --live", description: "Prove Telegram delivery with a platform message id" }]

    yield* Console.log(respond("gateway doctor", report, nextActions, report.ok))
  }),
).pipe(Command.withDescription("Glanceable gateway safety check; --live proves Telegram delivery"))

// ── gateway restart ─────────────────────────────────────────────────

const gatewayRestart = Command.make("restart", {}, () =>
  Effect.gen(function* () {
    const launchd = inspectGatewayLaunchd()
    const MAX_RESTART_WAIT_SECONDS = 30

    const runLaunchctl = (command: string, timeout = 5000): { ok: boolean; error?: string } => {
      try {
        execSync(command, { timeout, stdio: "pipe" })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `${error}` }
      }
    }

    const oldPid = readGatewayPidFile() ?? launchd.pid ?? findGatewayDaemonPid()
    const warnings: string[] = []
    const restartRequestedAt = new Date().toISOString()
    try {
      writeGatewayRestartMarker({
        status: "requested",
        requestedAt: restartRequestedAt,
        previousPid: oldPid,
      })
    } catch (error) {
      warnings.push(`operator restart marker write failed: ${String(error)}`)
    }

    const redis = yield* makeRedis()
    yield* Effect.tryPromise({
      try: async () => {
        await redis.srem("joelclaw:gateway:sessions", "gateway")
        await redis.del("joelclaw:events:gateway")
      },
      catch: () => {},
    })
    yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

    if (oldPid) {
      try {
        execSync(`kill -TERM ${oldPid}`, {
          timeout: 5_000,
          stdio: "pipe",
        })
      } catch {
        // best effort — launchctl kickstart below is the authoritative restart path
      }
    }

    let waited = 0
    while (waited < 5000 && oldPid) {
      if (!isPidAlive(parseInt(oldPid, 10))) break
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 500)))
      waited += 500
    }

    const installerRequired =
      launchd.domain === "system"
      && !existsSync(launchd.plistPath)
      && existsSync(GATEWAY_INSTALLER_PATH)

    let enableResult = { ok: false as boolean, error: undefined as string | undefined }
    let bootstrapResult = { ok: false as boolean, error: undefined as string | undefined }
    let kickstartResult = { ok: false as boolean, error: undefined as string | undefined }
    let bootstrapAlreadyLoaded = false

    if (!installerRequired && !(launchd.domain === "system" && launchd.registered)) {
      enableResult = runLaunchctl(`launchctl enable ${launchd.service}`)

      if (existsSync(launchd.plistPath) && !launchd.registered) {
        bootstrapResult = runLaunchctl(`launchctl bootstrap ${launchd.bootstrapTarget} ${launchd.plistPath}`)
        bootstrapAlreadyLoaded =
          !bootstrapResult.ok
          && /already loaded|in progress|service is disabled/iu.test(bootstrapResult.error ?? "")
      }

      kickstartResult = runLaunchctl(`launchctl kickstart -k ${launchd.service}`)
    } else if (installerRequired) {
      warnings.push(
        `gateway system daemon is not installed; run sudo ${GATEWAY_INSTALLER_PATH} to install ${GATEWAY_LAUNCHD_LABEL}`,
      )
    }

    let newPid: string | null = null
    let attempts = 0
    while (attempts < MAX_RESTART_WAIT_SECONDS) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1000)))
      attempts++
      const pidCandidate = readGatewayPidFile() ?? inspectGatewayLaunchd().pid ?? findGatewayDaemonPid()
      if (!pidCandidate) continue
      if (oldPid && pidCandidate === oldPid && isPidAlive(parseInt(pidCandidate, 10))) continue
      if (!isPidAlive(parseInt(pidCandidate, 10))) continue
      newPid = pidCandidate
      break
    }

    const launchdAfter = inspectGatewayLaunchd()
    let logTail = ""
    try {
      logTail = execSync(`tail -5 ${LOG_FILE}`, { encoding: "utf-8", timeout: 3000 }).trim()
    } catch {}

    if (!installerRequired && !(launchd.domain === "system" && launchd.registered) && !enableResult.ok) {
      warnings.push(`launchctl enable failed: ${enableResult.error}`)
    }
    if (!installerRequired && !(launchd.domain === "system" && launchd.registered) && !bootstrapResult.ok && !bootstrapAlreadyLoaded && existsSync(launchd.plistPath) && !launchd.registered) {
      warnings.push(`launchctl bootstrap failed: ${bootstrapResult.error}`)
    }
    if (!installerRequired && !(launchd.domain === "system" && launchd.registered) && !kickstartResult.ok) {
      warnings.push(`launchctl kickstart failed: ${kickstartResult.error}`)
    }
    if (launchdAfter.disabled === true) warnings.push(`launchd service ${launchdAfter.service} still disabled after restart`)

    const restarted = !!newPid && launchdAfter.disabled !== true
    try {
      writeGatewayRestartMarker({
        status: restarted ? "completed" : "failed",
        requestedAt: restartRequestedAt,
        completedAt: new Date().toISOString(),
        previousPid: oldPid,
        newPid,
      })
    } catch (error) {
      warnings.push(`operator restart marker completion failed: ${String(error)}`)
    }

    const postRestartHealth = newPid
      ? yield* Effect.promise(() => waitForGatewayHealthSnapshot(15_000))
      : null
    const doctor = yield* Effect.promise(() => collectGatewayDoctor(
      { live: false },
      { health: async () => postRestartHealth },
    ))
    const ok = restarted && doctor.ok
    const nextActions: NextAction[] = doctor.ok
      ? [
          { command: "joelclaw gateway doctor --live", description: "Prove Telegram delivery with a platform message id" },
          { command: "joelclaw gateway status", description: "Inspect detailed gateway state" },
        ]
      : doctor.stages
          .filter((stage) => stage.status === "FAIL")
          .flatMap((stage) => stage.remediation)
          .filter((command, index, all) => all.indexOf(command) === index)
          .map((command) => ({ command, description: "Repair a failed gateway doctor stage" }))
    if (installerRequired) {
      nextActions.push({
        command: `sudo ${GATEWAY_INSTALLER_PATH}`,
        description: "Install the boot-safe system daemon set (required for headless gateway startup)",
      })
    }

    yield* Console.log(respond(
      "gateway restart",
      {
        domain: launchd.domain,
        service: launchd.service,
        plistPath: launchd.plistPath,
        previousPid: oldPid,
        newPid: newPid ?? "unknown",
        restarted,
        waitedMs: attempts * 1000,
        actions: {
          enable: enableResult.ok,
          bootstrap: bootstrapResult.ok || bootstrapAlreadyLoaded,
          kickstart: kickstartResult.ok,
        },
        log: logTail.split("\n").slice(-3),
        doctor: {
          ok: doctor.ok,
          lines: doctor.lines,
          stages: doctor.stages,
          warnings: doctor.warnings,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      nextActions,
      ok,
    ))
  }),
).pipe(Command.withDescription("Restart daemon (kill, clean Redis, respawn)"))

const gatewayEnable = Command.make("enable", {}, () =>
  Effect.gen(function* () {
    const launchd = inspectGatewayLaunchd()

    const runLaunchctl = (command: string, timeout = 5000): { ok: boolean; error?: string } => {
      try {
        execSync(command, { timeout, stdio: "pipe" })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `${error}` }
      }
    }

    const installerRequired =
      launchd.domain === "system"
      && !existsSync(launchd.plistPath)
      && existsSync(GATEWAY_INSTALLER_PATH)

    let enableResult = { ok: false as boolean, error: undefined as string | undefined }
    let bootstrapResult = { ok: false as boolean, error: undefined as string | undefined }
    let kickstartResult = { ok: false as boolean, error: undefined as string | undefined }
    let bootstrapAlreadyLoaded = false

    if (!installerRequired && !(launchd.domain === "system" && launchd.registered)) {
      enableResult = runLaunchctl(`launchctl enable ${launchd.service}`)

      if (existsSync(launchd.plistPath) && !launchd.registered) {
        bootstrapResult = runLaunchctl(`launchctl bootstrap ${launchd.bootstrapTarget} ${launchd.plistPath}`)
        bootstrapAlreadyLoaded =
          !bootstrapResult.ok
          && /already loaded|in progress|service is disabled/iu.test(bootstrapResult.error ?? "")
      }

      kickstartResult = runLaunchctl(`launchctl kickstart -k ${launchd.service}`)
    }

    let pid: string | null = null
    let attempts = 0
    while (attempts < 20) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 500)))
      attempts++
      const launchdNow = inspectGatewayLaunchd()
      const pidCandidate = launchdNow.pid ?? findGatewayDaemonPid()
      if (!pidCandidate) continue
      const parsedPid = Number.parseInt(pidCandidate, 10)
      if (!Number.isInteger(parsedPid) || !isPidAlive(parsedPid)) continue
      pid = pidCandidate
      break
    }

    const launchdAfter = inspectGatewayLaunchd()
    const warnings: string[] = []
    if (installerRequired) {
      warnings.push(
        `gateway system daemon is not installed; run sudo ${GATEWAY_INSTALLER_PATH} to install ${GATEWAY_LAUNCHD_LABEL}`,
      )
    } else if (!(launchd.domain === "system" && launchd.registered)) {
      if (!enableResult.ok) warnings.push(`launchctl enable failed: ${enableResult.error}`)
      if (!bootstrapResult.ok && !bootstrapAlreadyLoaded && existsSync(launchd.plistPath) && !launchd.registered) {
        warnings.push(`launchctl bootstrap failed: ${bootstrapResult.error}`)
      }
      if (!kickstartResult.ok) warnings.push(`launchctl kickstart failed: ${kickstartResult.error}`)
    }
    if (launchdAfter.disabled === true) warnings.push(`launchd service ${launchdAfter.service} still disabled after enable`)

    const ok = launchdAfter.disabled !== true && !!pid
    const nextActions: NextAction[] = [
      { command: "joelclaw gateway status", description: "Verify gateway session registration" },
      { command: "joelclaw gateway test", description: "Verify e2e event delivery" },
      { command: "joelclaw gateway diagnose", description: "Run full diagnostic if still unhealthy" },
    ]
    if (installerRequired) {
      nextActions.push({
        command: `sudo ${GATEWAY_INSTALLER_PATH}`,
        description: "Install the boot-safe system daemon set (required for headless gateway startup)",
      })
    }

    yield* Console.log(respond(
      "gateway enable",
      {
        domain: launchdAfter.domain,
        service: launchdAfter.service,
        plistPath: launchdAfter.plistPath,
        enabled: launchdAfter.disabled !== true,
        registered: launchdAfter.registered,
        state: launchdAfter.state,
        pid,
        actions: {
          enable: enableResult.ok,
          bootstrap: bootstrapResult.ok || bootstrapAlreadyLoaded,
          kickstart: kickstartResult.ok,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      nextActions,
      ok,
    ))
  }),
).pipe(Command.withDescription("Enable com.joel.gateway launch agent and start daemon"))

// ── gateway stream (ADR-0058) ───────────────────────────────────────

import {
  emitError,
  emitEvent,
  emitLog,
  emitResult,
  emitStart,
} from "../stream"

function safeDisconnect(client: { disconnect: () => void } | undefined): void {
  if (!client) return
  try {
    client.disconnect()
  } catch {
    // best effort
  }
}

const gatewayStream = Command.make(
  "stream",
  {
    timeout: Options.integer("timeout").pipe(
      Options.withDefault(0),
      Options.withDescription("Stop after N seconds (0 = indefinite)"),
    ),
    channel: Options.text("channel").pipe(
      Options.withDefault("gateway"),
      Options.withDescription("Session channel to subscribe to (default: gateway)"),
    ),
  },
  ({ timeout, channel }) =>
    Effect.gen(function* () {
      const cmd = `joelclaw gateway stream`
      const channelName = `joelclaw:notify:${channel}`

      const Redis = (yield* Effect.tryPromise({
        try: () => import("ioredis"),
        catch: (e) => new Error(`ioredis: ${e}`),
      })).default

      const sub = new Redis({
        host: process.env.REDIS_HOST ?? "localhost",
        port: parseInt(process.env.REDIS_PORT ?? "6379", 10),
        lazyConnect: true,
        connectTimeout: 3000,
        retryStrategy: (times: number) => (times > 3 ? null : Math.min(times * 500, 5000)),
      })

      try {
        yield* Effect.tryPromise({
          try: () => sub.connect(),
          catch: (e) => new Error(`Redis: ${e}`),
        })
      } catch {
        emitError(cmd, "Redis connection failed", "REDIS_CONNECT_FAILED",
          "Check Redis: kubectl get pods -n joelclaw | grep redis", [
            { command: "joelclaw gateway status", description: "Check gateway health" },
          ])
        return
      }

      emitStart(cmd)
      emitLog("info", `Subscribed to ${channelName} — streaming events (ctrl-c to stop)`)

      let ended = false
      let eventCount = 0
      const startTime = Date.now()

      const onSignal = () => {
        ended = true
        safeDisconnect(sub)
        emitResult(cmd, {
          reason: "interrupted",
          events_received: eventCount,
          duration_ms: Date.now() - startTime,
        }, [
          { command: "joelclaw gateway status", description: "Check gateway health" },
          { command: "joelclaw gateway events", description: "Peek at pending events" },
        ])
        process.exit(0)
      }
      process.on("SIGINT", onSignal)
      process.on("SIGTERM", onSignal)

      // Also subscribe to the event list channel for LPUSH notifications
      sub.on("message", (_ch: string, message: string) => {
        if (ended) return
        eventCount++
        try {
          const parsed = JSON.parse(message)
          emitEvent(parsed.type ?? parsed.eventId ?? "unknown", parsed)
        } catch {
          emitLog("warn", `Unparseable: ${message.slice(0, 200)}`)
        }
      })

      yield* Effect.tryPromise({
        try: () => sub.subscribe(channelName),
        catch: (e) => new Error(`Subscribe: ${e}`),
      })

      // Wait until timeout or signal
      if (timeout > 0) {
        yield* Effect.tryPromise({
          try: () => new Promise((resolve) => setTimeout(resolve, timeout * 1000)),
          catch: () => new Error("sleep"),
        })
        emitLog("info", `Timeout reached (${timeout}s)`)
      } else {
        // Block indefinitely — signals handle exit
        while (!ended) {
          yield* Effect.tryPromise({
            try: () => new Promise((resolve) => setTimeout(resolve, 60_000)),
            catch: () => new Error("sleep"),
          })
        }
      }

      ended = true
      process.off("SIGINT", onSignal)
      process.off("SIGTERM", onSignal)
      safeDisconnect(sub)

      emitResult(cmd, {
        reason: timeout > 0 ? "timeout" : "ended",
        events_received: eventCount,
        duration_ms: Date.now() - startTime,
      }, [
        { command: "joelclaw gateway status", description: "Check gateway health" },
        { command: `joelclaw gateway stream`, description: "Resume streaming" },
      ])
    }),
).pipe(Command.withDescription("NDJSON stream of gateway events (ADR-0058)"))

// ── gateway diagnose ────────────────────────────────────────────────

const diagnoseHours = Options.integer("hours").pipe(
  Options.withDefault(1),
  Options.withDescription("How far back to scan logs (hours, default: 1)"),
)

const diagnoseLines = Options.integer("lines").pipe(
  Options.withDefault(100),
  Options.withDescription("Max log lines to scan per source (default: 100)"),
)

const LOG_FILE = "/tmp/joelclaw/gateway.log"
const ERR_FILE = "/tmp/joelclaw/gateway.err"
const PID_FILE = "/tmp/joelclaw/gateway.pid"
const SESSION_DIR = `${process.env.HOME}/.joelclaw/sessions/gateway`
const GATEWAY_LAUNCHD_LABEL = "com.joel.gateway"
const GATEWAY_DAEMON_MATCH = "/Users/joel/Code/joelhooks/joelclaw/packages/gateway/src/daemon.ts"
const GATEWAY_SYSTEM_PLIST_PATH = `/Library/LaunchDaemons/${GATEWAY_LAUNCHD_LABEL}.plist`
const GATEWAY_GUI_PLIST_PATH = `${process.env.HOME}/Library/LaunchAgents/${GATEWAY_LAUNCHD_LABEL}.plist`
const GATEWAY_INSTALLER_PATH = `${process.env.HOME}/Code/joelhooks/joelclaw/infra/install-critical-launchdaemons.sh`
const GATEWAY_START_SCRIPT_PATH = `${process.env.HOME}/.joelclaw/scripts/gateway-start.sh`

type GatewayLaunchdDomain = "system" | "gui"

type GatewayLaunchdSnapshot = {
  domain: GatewayLaunchdDomain
  bootstrapTarget: string
  service: string
  plistPath: string
  disabled: boolean | null
  registered: boolean
  pid: string | null
  state: string | null
  lastExitCode: string | null
}

type DiagLayer = {
  layer: string
  status: "ok" | "degraded" | "failed" | "skipped"
  detail: string
  findings?: string[]
}

function readGatewayPidFile(): string | null {
  try {
    if (!existsSync(PID_FILE)) return null
    const pid = readFileSync(PID_FILE, "utf-8").trim()
    return /^\d+$/.test(pid) ? pid : null
  } catch {
    return null
  }
}

const KNOWN_ERR_PATTERNS: Array<{ pattern: RegExp; label: string; severity: "error" | "warn" }> = [
  { pattern: /Agent is already processing/i, label: "session-busy", severity: "error" },
  { pattern: /fallback activated/i, label: "model-fallback", severity: "error" },
  { pattern: /no streaming tokens after/i, label: "model-timeout", severity: "error" },
  { pattern: /session still streaming, retrying/i, label: "streaming-retry", severity: "warn" },
  { pattern: /session appears stuck/i, label: "watchdog-stuck", severity: "error" },
  { pattern: /stuck recovery timed out/i, label: "watchdog-stuck-timeout", severity: "error" },
  { pattern: /session appears dead/i, label: "watchdog-dead", severity: "error" },
  { pattern: /prompt failed.*consecutiveFailures/i, label: "prompt-failure", severity: "error" },
  { pattern: /OTEL emit request failed/i, label: "otel-timeout", severity: "warn" },
  { pattern: /Redis connection failed|ECONNREFUSED/i, label: "redis-down", severity: "error" },
  { pattern: /gracefulShutdown/i, label: "self-restart", severity: "warn" },
]

function tailFile(path: string, maxLines: number): string[] {
  try {
    const out = execSync(`tail -${maxLines} "${path}" 2>/dev/null`, {
      encoding: "utf-8",
      timeout: 3000,
    })
    return out.split("\n").filter(Boolean)
  } catch {
    return []
  }
}

function scanForPatterns(lines: string[]): Array<{ label: string; severity: string; count: number; lastLine: string }> {
  const hits = new Map<string, { severity: string; count: number; lastLine: string }>()
  for (const line of lines) {
    for (const { pattern, label, severity } of KNOWN_ERR_PATTERNS) {
      if (pattern.test(line)) {
        const existing = hits.get(label)
        if (existing) {
          existing.count++
          existing.lastLine = line.slice(0, 200)
        } else {
          hits.set(label, { severity, count: 1, lastLine: line.slice(0, 200) })
        }
      }
    }
  }
  return Array.from(hits.entries()).map(([label, info]) => ({
    label,
    severity: info.severity,
    count: info.count,
    lastLine: info.lastLine,
  }))
}

function parseLaunchctlField(raw: string, field: string): string | null {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = raw.match(new RegExp(`^\\s*${escaped}\\s*=\\s*(.+)$`, "mi"))
  return match?.[1]?.trim() ?? null
}

function parseLaunchctlDisabled(raw: string, label: string): boolean | null {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = raw.match(new RegExp(`"${escapedLabel}"\\s*=>\\s*(disabled|enabled)`, "i"))
  if (!match) return null
  return match[1]?.toLowerCase() === "disabled"
}

function inspectGatewayLaunchdDomain(domain: GatewayLaunchdDomain): GatewayLaunchdSnapshot {
  const uid = process.getuid?.() ?? 0
  const bootstrapTarget = domain === "system" ? "system" : `gui/${uid}`
  const service = `${bootstrapTarget}/${GATEWAY_LAUNCHD_LABEL}`
  const plistPath = domain === "system" ? GATEWAY_SYSTEM_PLIST_PATH : GATEWAY_GUI_PLIST_PATH

  let disabled: boolean | null = null
  try {
    const output = execSync(`launchctl print-disabled ${bootstrapTarget} 2>/dev/null`, {
      encoding: "utf-8",
      timeout: 3000,
    })
    disabled = parseLaunchctlDisabled(output, GATEWAY_LAUNCHD_LABEL)
  } catch {
    // ignore
  }

  try {
    const output = execSync(`launchctl print ${service} 2>/dev/null`, {
      encoding: "utf-8",
      timeout: 3000,
    })
    const pidRaw = parseLaunchctlField(output, "pid")

    return {
      domain,
      bootstrapTarget,
      service,
      plistPath,
      disabled,
      registered: true,
      pid: pidRaw && /^\d+$/.test(pidRaw) ? pidRaw : null,
      state: parseLaunchctlField(output, "state"),
      lastExitCode: parseLaunchctlField(output, "last exit code"),
    }
  } catch {
    return {
      domain,
      bootstrapTarget,
      service,
      plistPath,
      disabled,
      registered: false,
      pid: null,
      state: null,
      lastExitCode: null,
    }
  }
}

function inspectGatewayLaunchd(): GatewayLaunchdSnapshot {
  const systemSnapshot = inspectGatewayLaunchdDomain("system")
  if (systemSnapshot.registered || existsSync(systemSnapshot.plistPath)) {
    return systemSnapshot
  }

  const guiSnapshot = inspectGatewayLaunchdDomain("gui")
  if (guiSnapshot.registered || guiSnapshot.disabled !== null || existsSync(guiSnapshot.plistPath)) {
    return guiSnapshot
  }

  return systemSnapshot
}

function findGatewayDaemonPid(): string | null {
  try {
    const pid = execSync(`pgrep -f '${GATEWAY_DAEMON_MATCH}' | head -n 1`, {
      encoding: "utf-8",
      timeout: 2000,
      stdio: "pipe",
    }).trim()
    return /^\d+$/.test(pid) ? pid : null
  } catch {
    return null
  }
}

const gatewayDiagnose = Command.make("diagnose", { hours: diagnoseHours, lines: diagnoseLines }, ({ hours, lines: maxLines }) =>
  Effect.gen(function* () {
    const layers: DiagLayer[] = []
    const ts = new Date().toISOString()

    // ── Layer 0: Process Health ──
    const launchd = inspectGatewayLaunchd()

    let pidFileValue: string | null = null
    try {
      pidFileValue = readFileSync(PID_FILE, "utf-8").trim()
    } catch { /* missing */ }

    const daemonPid = launchd.pid ?? findGatewayDaemonPid() ?? pidFileValue
    const daemonPidLabel = daemonPid ?? "unknown"
    const processAlive = daemonPid ? isPidAlive(parseInt(daemonPid, 10)) : false
    const pidFileMatches = daemonPid !== null && pidFileValue !== null && daemonPid === pidFileValue
    const launchdState = launchd.state ?? (launchd.registered ? "unknown" : "not registered")
    const disabledState =
      launchd.disabled === null
        ? "unknown"
        : launchd.disabled
          ? "disabled"
          : "enabled"

    if (launchd.disabled === true && processAlive) {
      layers.push({
        layer: "process",
        status: "degraded",
        detail: `PID ${daemonPidLabel} alive but launchd service ${GATEWAY_LAUNCHD_LABEL} is disabled`,
      })
    } else if (launchd.disabled === true) {
      layers.push({
        layer: "process",
        status: "failed",
        detail: `Launchd service ${GATEWAY_LAUNCHD_LABEL} is disabled`,
      })
    } else if (processAlive && launchd.registered) {
      if (pidFileValue && !pidFileMatches) {
        layers.push({
          layer: "process",
          status: "degraded",
          detail: `PID ${daemonPidLabel} alive, launchd state ${launchdState}, PID file stale (file: ${pidFileValue})`,
        })
      } else {
        layers.push({
          layer: "process",
          status: "ok",
          detail: `PID ${daemonPidLabel} alive, launchd state ${launchdState}, PID file ${pidFileValue ? "matches" : "missing"}`,
        })
      }
    } else if (processAlive) {
      layers.push({
        layer: "process",
        status: "degraded",
        detail: `PID ${daemonPidLabel} alive but launchd service is not registered`,
      })
    } else {
      const lastExitDetail = launchd.lastExitCode ? `, lastExit: ${launchd.lastExitCode}` : ""
      layers.push({
        layer: "process",
        status: "failed",
        detail: `Daemon not running (launchd: ${launchdState}, disabled: ${disabledState}${lastExitDetail}, pidFile: ${pidFileValue})`,
      })
    }

    // ── Layer 1: CLI Status ──
    let redisOk = false
    let gatewayMode: "normal" | "redis_degraded" = "normal"
    let sessionCount = 0
    let totalPending = 0
    let degradedCapabilityCount = 0
    let sessionPressureHealth: string | undefined
    let sessionPressureUsagePercent: number | undefined
    let sessionPressureNextAction: string | undefined
    let sessionPressureNextThresholdSummary: string | undefined
    let sessionPressureLastCompactionAgeMs: number | undefined
    let sessionPressureSessionAgeMs: number | undefined
    let sessionPressureActiveThreads: number | undefined
    let sessionPressureWarmThreads: number | undefined
    let sessionPressureTotalThreads: number | undefined
    let sessionPressureFallbackActive: boolean | undefined
    let sessionPressureFallbackActivationCount: number | undefined
    let sessionPressureConsecutiveFailures: number | undefined
    let sessionPressureReasons: string[] = []
    let sessionPressureLastNotifiedHealth: string | undefined
    let sessionPressureLastNotifiedAt: string | undefined
    let supersessionActive = false
    let supersessionActiveSource: string | undefined
    let supersessionLastSource: string | undefined
    let supersessionLastAt: string | undefined
    let supersessionLastDroppedQueued: number | undefined
    let supersessionLastAbortRequested: boolean | undefined
    let batchingWindowMs: number | undefined
    let batchingPendingCount = 0
    let batchingPendingSources: string[] = []
    let batchingLastSource: string | undefined
    let batchingLastFlushedAt: string | undefined
    let batchingLastMessageCount: number | undefined
    let callbackTimeoutMs: number | undefined
    let callbackActiveCount = 0
    let callbackActiveRoutes: string[] = []
    let callbackActiveKinds: string[] = []
    let callbackLastCompletedKind: string | undefined
    let callbackLastCompletedRoute: string | undefined
    let callbackLastCompletedAt: string | undefined
    let callbackLastCompletedTraceId: string | undefined
    let callbackLastFailedKind: string | undefined
    let callbackLastFailedRoute: string | undefined
    let callbackLastFailedAt: string | undefined
    let callbackLastFailedTraceId: string | undefined
    let callbackLastFailedError: string | undefined
    let callbackLastTimedOutKind: string | undefined
    let callbackLastTimedOutRoute: string | undefined
    let callbackLastTimedOutAt: string | undefined
    let callbackLastTimedOutTraceId: string | undefined
    let callbackLastTimedOutError: string | undefined
    let channelSnapshots: Record<string, unknown> = {}
    let channelHealthOverall: string | undefined
    let channelHealthDegradedChannels: string[] = []
    let channelHealthMutedChannels: string[] = []
    let channelHealthLastEventChannel: string | undefined
    let channelHealthLastEventKind: string | undefined
    let channelHealthLastEventAt: string | undefined
    let channelHealthLastEventDetail: string | undefined
    let channelHealthLastEventMuted: boolean | undefined
    let channelHealthLastEventMuteReason: string | undefined
    let channelHealRestartThreshold: number | undefined
    let channelHealCooldownMs: number | undefined
    let channelHealPolicies: string[] = []
    let channelHealScheduled: string[] = []
    let channelHealFailures: string[] = []
    let channelHealManualRequired: string[] = []
    let channelHealManualCommands: string[] = []
    let checkpointSentThisTurn = false
    let pendingDeployVerificationCount = 0
    try {
      const raw = execSync("joelclaw gateway status 2>/dev/null", { encoding: "utf-8", timeout: 10000 })
      const parsed = JSON.parse(raw)
      const pressure = parsed.result?.sessionPressure ?? {}
      const supersession = parsed.result?.supersession ?? {}
      const channelHealth = parsed.result?.channelHealth ?? {}
      channelSnapshots = typeof parsed.result?.channels === "object" && parsed.result.channels !== null
        ? parsed.result.channels as Record<string, unknown>
        : {}
      const callbackTracing = parsed.result?.operatorTracing ?? parsed.result?.callbackTracing ?? {}
      redisOk = parsed.result?.redis === "connected"
      gatewayMode = parsed.result?.mode === "redis_degraded" ? "redis_degraded" : "normal"
      const sessions = parsed.result?.activeSessions ?? []
      sessionCount = sessions.length
      totalPending = sessions.reduce((s: number, sess: any) => s + (sess.pending ?? 0), 0)
      degradedCapabilityCount = Array.isArray(parsed.result?.degradedCapabilities)
        ? parsed.result.degradedCapabilities.length
        : 0
      sessionPressureHealth = typeof pressure.health === "string"
        ? pressure.health
        : undefined
      sessionPressureUsagePercent = typeof pressure.usagePercent === "number" ? pressure.usagePercent : undefined
      sessionPressureNextAction = typeof pressure.nextAction === "string" ? pressure.nextAction : undefined
      sessionPressureNextThresholdSummary = typeof pressure.nextThresholdSummary === "string"
        ? pressure.nextThresholdSummary
        : undefined
      sessionPressureLastCompactionAgeMs = typeof pressure.lastCompactionAgeMs === "number" ? pressure.lastCompactionAgeMs : undefined
      sessionPressureSessionAgeMs = typeof pressure.sessionAgeMs === "number" ? pressure.sessionAgeMs : undefined
      sessionPressureActiveThreads = typeof pressure.activeThreads === "number" ? pressure.activeThreads : undefined
      sessionPressureWarmThreads = typeof pressure.warmThreads === "number" ? pressure.warmThreads : undefined
      sessionPressureTotalThreads = typeof pressure.totalThreads === "number" ? pressure.totalThreads : undefined
      sessionPressureFallbackActive = typeof pressure.fallbackActive === "boolean" ? pressure.fallbackActive : undefined
      sessionPressureFallbackActivationCount = typeof pressure.fallbackActivationCount === "number"
        ? pressure.fallbackActivationCount
        : undefined
      sessionPressureConsecutiveFailures = typeof pressure.consecutivePromptFailures === "number"
        ? pressure.consecutivePromptFailures
        : undefined
      sessionPressureReasons = Array.isArray(pressure.reasons)
        ? pressure.reasons.filter((reason: unknown): reason is string => typeof reason === "string")
        : []
      sessionPressureLastNotifiedHealth = typeof pressure.alerting?.lastNotifiedHealth === "string"
        ? pressure.alerting.lastNotifiedHealth
        : undefined
      sessionPressureLastNotifiedAt = typeof pressure.alerting?.lastNotifiedAt === "string"
        ? pressure.alerting.lastNotifiedAt
        : undefined
      supersessionActive = supersession.activeRequest?.superseded === true
      supersessionActiveSource = typeof supersession.activeRequest?.source === "string"
        ? supersession.activeRequest.source
        : undefined
      supersessionLastSource = typeof supersession.lastEvent?.source === "string"
        ? supersession.lastEvent.source
        : undefined
      supersessionLastAt = typeof supersession.lastEvent?.enqueuedAt === "string"
        ? supersession.lastEvent.enqueuedAt
        : undefined
      supersessionLastDroppedQueued = typeof supersession.lastEvent?.droppedQueued === "number"
        ? supersession.lastEvent.droppedQueued
        : undefined
      supersessionLastAbortRequested = typeof supersession.lastEvent?.abortRequested === "boolean"
        ? supersession.lastEvent.abortRequested
        : undefined
      batchingWindowMs = typeof supersession.batching?.windowMs === "number"
        ? supersession.batching.windowMs
        : undefined
      batchingPendingCount = typeof supersession.batching?.pendingCount === "number"
        ? supersession.batching.pendingCount
        : 0
      batchingPendingSources = Array.isArray(supersession.batching?.pendingSources)
        ? supersession.batching.pendingSources.filter((source: unknown): source is string => typeof source === "string")
        : []
      batchingLastSource = typeof supersession.batching?.lastFlush?.source === "string"
        ? supersession.batching.lastFlush.source
        : undefined
      batchingLastFlushedAt = typeof supersession.batching?.lastFlush?.flushedAt === "string"
        ? supersession.batching.lastFlush.flushedAt
        : undefined
      batchingLastMessageCount = typeof supersession.batching?.lastFlush?.messageCount === "number"
        ? supersession.batching.lastFlush.messageCount
        : undefined
      callbackTimeoutMs = typeof callbackTracing.timeoutMs === "number"
        ? callbackTracing.timeoutMs
        : undefined
      callbackActiveCount = typeof callbackTracing.activeCount === "number"
        ? callbackTracing.activeCount
        : 0
      callbackActiveRoutes = Array.isArray(callbackTracing.activeRoutes)
        ? callbackTracing.activeRoutes.filter((route: unknown): route is string => typeof route === "string")
        : []
      callbackActiveKinds = Array.isArray(callbackTracing.activeKinds)
        ? callbackTracing.activeKinds.filter((kind: unknown): kind is string => typeof kind === "string")
        : []
      callbackLastCompletedKind = typeof callbackTracing.lastCompleted?.kind === "string"
        ? callbackTracing.lastCompleted.kind
        : undefined
      callbackLastCompletedRoute = typeof callbackTracing.lastCompleted?.route === "string"
        ? callbackTracing.lastCompleted.route
        : undefined
      callbackLastCompletedAt = typeof callbackTracing.lastCompleted?.completedAt === "string"
        ? callbackTracing.lastCompleted.completedAt
        : undefined
      callbackLastCompletedTraceId = typeof callbackTracing.lastCompleted?.traceId === "string"
        ? callbackTracing.lastCompleted.traceId
        : undefined
      callbackLastFailedKind = typeof callbackTracing.lastFailed?.kind === "string"
        ? callbackTracing.lastFailed.kind
        : undefined
      callbackLastFailedRoute = typeof callbackTracing.lastFailed?.route === "string"
        ? callbackTracing.lastFailed.route
        : undefined
      callbackLastFailedAt = typeof callbackTracing.lastFailed?.failedAt === "string"
        ? callbackTracing.lastFailed.failedAt
        : undefined
      callbackLastFailedTraceId = typeof callbackTracing.lastFailed?.traceId === "string"
        ? callbackTracing.lastFailed.traceId
        : undefined
      callbackLastFailedError = typeof callbackTracing.lastFailed?.error === "string"
        ? callbackTracing.lastFailed.error
        : undefined
      callbackLastTimedOutKind = typeof callbackTracing.lastTimedOut?.kind === "string"
        ? callbackTracing.lastTimedOut.kind
        : undefined
      callbackLastTimedOutRoute = typeof callbackTracing.lastTimedOut?.route === "string"
        ? callbackTracing.lastTimedOut.route
        : undefined
      callbackLastTimedOutAt = typeof callbackTracing.lastTimedOut?.timedOutAt === "string"
        ? callbackTracing.lastTimedOut.timedOutAt
        : undefined
      callbackLastTimedOutTraceId = typeof callbackTracing.lastTimedOut?.traceId === "string"
        ? callbackTracing.lastTimedOut.traceId
        : undefined
      callbackLastTimedOutError = typeof callbackTracing.lastTimedOut?.error === "string"
        ? callbackTracing.lastTimedOut.error
        : undefined
      channelHealthOverall = typeof channelHealth.overall === "string"
        ? channelHealth.overall
        : undefined
      channelHealthDegradedChannels = Array.isArray(channelHealth.degradedChannels)
        ? channelHealth.degradedChannels.filter((channel: unknown): channel is string => typeof channel === "string")
        : []
      channelHealthMutedChannels = Array.isArray(channelHealth.alerting?.mutedChannels)
        ? channelHealth.alerting.mutedChannels.filter((channel: unknown): channel is string => typeof channel === "string")
        : []
      channelHealthLastEventChannel = typeof channelHealth.alerting?.lastEvent?.channel === "string"
        ? channelHealth.alerting.lastEvent.channel
        : undefined
      channelHealthLastEventKind = typeof channelHealth.alerting?.lastEvent?.kind === "string"
        ? channelHealth.alerting.lastEvent.kind
        : undefined
      channelHealthLastEventAt = typeof channelHealth.alerting?.lastEvent?.at === "string"
        ? channelHealth.alerting.lastEvent.at
        : undefined
      channelHealthLastEventDetail = typeof channelHealth.alerting?.lastEvent?.detail === "string"
        ? channelHealth.alerting.lastEvent.detail
        : undefined
      channelHealthLastEventMuted = typeof channelHealth.alerting?.lastEvent?.muted === "boolean"
        ? channelHealth.alerting.lastEvent.muted
        : undefined
      channelHealthLastEventMuteReason = typeof channelHealth.alerting?.lastEvent?.muteReason === "string"
        ? channelHealth.alerting.lastEvent.muteReason
        : undefined
      channelHealRestartThreshold = typeof channelHealth.healing?.restartAfterConsecutiveDegraded === "number"
        ? channelHealth.healing.restartAfterConsecutiveDegraded
        : undefined
      channelHealCooldownMs = typeof channelHealth.healing?.cooldownMs === "number"
        ? channelHealth.healing.cooldownMs
        : undefined
      const healingChannels = typeof channelHealth.healing?.channels === "object" && channelHealth.healing.channels !== null
        ? channelHealth.healing.channels as Record<string, Record<string, unknown>>
        : {}
      channelHealPolicies = Object.entries(healingChannels)
        .filter(([, value]) => typeof value.policy === "string" && value.policy !== "none")
        .map(([channel, value]) => `${channel}:${value.policy}`)
      channelHealScheduled = Object.entries(healingChannels)
        .filter(([, value]) => value.lastAttemptStatus === "scheduled")
        .map(([channel, value]) => `${channel}${typeof value.consecutiveDegradedCount === "number" ? `(${value.consecutiveDegradedCount})` : ""}`)
      channelHealFailures = Object.entries(healingChannels)
        .filter(([, value]) => value.lastAttemptStatus === "failed")
        .map(([channel, value]) => {
          const error = typeof value.lastAttemptError === "string" ? value.lastAttemptError : "heal failed"
          return `${channel}: ${error}`
        })
      channelHealManualRequired = Object.entries(healingChannels)
        .filter(([, value]) => value.manualRepairRequired === true || (value.policy === "manual" && value.status === "degraded"))
        .map(([channel, value]) => {
          const summary = typeof value.manualRepairSummary === "string" && value.manualRepairSummary.length > 0
            ? value.manualRepairSummary
            : (typeof value.policyReason === "string" && value.policyReason.length > 0 ? value.policyReason : "manual operator repair required")
          return `${channel}: ${summary}`
        })
      channelHealManualCommands = Array.from(
        new Set(
          Object.entries(healingChannels)
            .flatMap(([channel, value]) => {
              if (!Array.isArray(value.manualRepairCommands)) return []
              return value.manualRepairCommands
                .filter((command): command is string => typeof command === "string" && command.trim().length > 0)
                .map((command) => `${channel} -> ${command}`)
            }),
        ),
      )
      checkpointSentThisTurn = parsed.result?.guardrails?.checkpointSentThisTurn === true
      pendingDeployVerificationCount = Array.isArray(parsed.result?.guardrails?.pendingDeployVerifications)
        ? parsed.result.guardrails.pendingDeployVerifications.length
        : 0

      if (gatewayMode === "redis_degraded" && parsed.result?.available !== false) {
        const findings = [
          `${degradedCapabilityCount} degraded capability${degradedCapabilityCount === 1 ? "" : "ies"}`,
          ...(sessionPressureHealth ? [`session pressure: ${sessionPressureHealth}`] : []),
          ...(checkpointSentThisTurn ? ["runtime checkpoint already sent this turn"] : []),
          ...(pendingDeployVerificationCount > 0 ? [`${pendingDeployVerificationCount} deploy verification pending`] : []),
        ]
        layers.push({
          layer: "cli-status",
          status: "degraded",
          detail: `Gateway available in redis_degraded mode, ${sessionCount} session(s), ${totalPending} pending`,
          findings,
        })
      } else if (redisOk && sessionCount > 0 && totalPending === 0) {
        layers.push({ layer: "cli-status", status: "ok", detail: `Redis connected, ${sessionCount} session(s), 0 pending` })
      } else if (redisOk) {
        const findings = [
          ...(sessionPressureHealth ? [`session pressure: ${sessionPressureHealth}`] : []),
          ...(checkpointSentThisTurn ? ["runtime checkpoint already sent this turn"] : []),
          ...(pendingDeployVerificationCount > 0 ? [`${pendingDeployVerificationCount} deploy verification pending`] : []),
        ]
        layers.push({
          layer: "cli-status",
          status: totalPending > 3 || checkpointSentThisTurn || pendingDeployVerificationCount > 0 ? "degraded" : "ok",
          detail: `Redis connected, ${sessionCount} session(s), ${totalPending} pending`,
          ...(findings.length > 0 ? { findings } : {}),
        })
      } else {
        layers.push({ layer: "cli-status", status: "failed", detail: "Redis not connected or no sessions" })
      }
    } catch (e) {
      layers.push({ layer: "cli-status", status: "failed", detail: `CLI status failed: ${e}` })
    }

    const sessionPressureFindings: string[] = []
    if (typeof sessionPressureUsagePercent === "number") {
      sessionPressureFindings.push(`context: ${sessionPressureUsagePercent}% used`)
    }
    if (typeof sessionPressureLastCompactionAgeMs === "number") {
      sessionPressureFindings.push(`last compaction: ${Math.round(sessionPressureLastCompactionAgeMs / 60_000)}m ago`)
    }
    if (typeof sessionPressureSessionAgeMs === "number") {
      sessionPressureFindings.push(`session age: ${Math.round((sessionPressureSessionAgeMs / 3_600_000) * 10) / 10}h`)
    }
    if (sessionPressureNextAction) {
      sessionPressureFindings.push(`next action: ${sessionPressureNextAction}`)
    }
    if (sessionPressureNextThresholdSummary) {
      sessionPressureFindings.push(`next threshold: ${sessionPressureNextThresholdSummary}`)
    }
    if (typeof sessionPressureTotalThreads === "number") {
      sessionPressureFindings.push(
        `threads: ${sessionPressureActiveThreads ?? 0} active / ${sessionPressureWarmThreads ?? 0} warm / ${sessionPressureTotalThreads} total`,
      )
    }
    if (
      typeof sessionPressureFallbackActivationCount === "number"
      || typeof sessionPressureConsecutiveFailures === "number"
      || typeof sessionPressureFallbackActive === "boolean"
    ) {
      sessionPressureFindings.push(
        `fallback: ${sessionPressureFallbackActive === true ? "active" : "inactive"}; activations: ${sessionPressureFallbackActivationCount ?? 0}; consecutive failures: ${sessionPressureConsecutiveFailures ?? 0}`,
      )
    }
    if (sessionPressureReasons.length > 0) {
      sessionPressureFindings.push(`signals: ${sessionPressureReasons.join(", ")}`)
    }
    if (sessionPressureLastNotifiedHealth && sessionPressureLastNotifiedAt) {
      sessionPressureFindings.push(`last alert: ${sessionPressureLastNotifiedHealth} at ${sessionPressureLastNotifiedAt}`)
    }

    if (sessionPressureHealth) {
      layers.push({
        layer: "session-pressure",
        status: sessionPressureHealth === "ok" ? "ok" : "degraded",
        detail: sessionPressureHealth === "ok"
          ? "Session pressure within guardrails"
          : `Session pressure ${sessionPressureHealth} — gateway should ${sessionPressureNextAction ?? "observe"}${sessionPressureNextThresholdSummary ? `; next threshold ${sessionPressureNextThresholdSummary}` : ""}`,
        ...(sessionPressureFindings.length > 0 ? { findings: sessionPressureFindings } : {}),
      })
    }

    const supersessionFindings: string[] = []
    if (supersessionActiveSource) {
      supersessionFindings.push(`active superseded source: ${supersessionActiveSource}`)
    }
    if (supersessionLastSource) {
      supersessionFindings.push(`last supersession source: ${supersessionLastSource}`)
    }
    if (supersessionLastAt) {
      supersessionFindings.push(`last supersession at: ${supersessionLastAt}`)
    }
    if (typeof supersessionLastDroppedQueued === "number") {
      supersessionFindings.push(`queued entries dropped: ${supersessionLastDroppedQueued}`)
    }
    if (typeof supersessionLastAbortRequested === "boolean") {
      supersessionFindings.push(`abort requested: ${supersessionLastAbortRequested ? "yes" : "no"}`)
    }
    if (typeof batchingWindowMs === "number") {
      supersessionFindings.push(`batch window: ${batchingWindowMs}ms`)
    }
    if (batchingPendingCount > 0) {
      supersessionFindings.push(`pending batches: ${batchingPendingCount}`)
    }
    if (batchingPendingSources.length > 0) {
      supersessionFindings.push(`pending batch sources: ${batchingPendingSources.join(", ")}`)
    }
    if (batchingLastSource) {
      supersessionFindings.push(`last batch source: ${batchingLastSource}`)
    }
    if (batchingLastFlushedAt) {
      supersessionFindings.push(`last batch flushed at: ${batchingLastFlushedAt}`)
    }
    if (typeof batchingLastMessageCount === "number") {
      supersessionFindings.push(`last batch message count: ${batchingLastMessageCount}`)
    }

    layers.push({
      layer: "interruptibility",
      status: supersessionActive ? "degraded" : "ok",
      detail: supersessionActive
        ? "Newer human turn superseded the active request"
        : batchingPendingCount > 0
          ? `Batching ${batchingPendingCount} human source${batchingPendingCount === 1 ? "" : "s"} before dispatch`
          : "Latest human turn wins; no supersession active",
      ...(supersessionFindings.length > 0 ? { findings: supersessionFindings } : {}),
    })

    const channelFindings: string[] = []
    const degradedChannels: string[] = []
    const channels = channelSnapshots as Record<string, Record<string, unknown>>

    const telegramChannel = channels.telegram ?? {}
    const telegramConfigured = telegramChannel.configured === true
    const telegramHealthy = telegramChannel.healthy === true
    const telegramLeaseEnabled = telegramChannel.leaseEnabled === true
    const telegramOwnerState = typeof telegramChannel.ownerState === "string" ? telegramChannel.ownerState : undefined
    const telegramPollingState = typeof telegramChannel.pollingState === "string" ? telegramChannel.pollingState : undefined
    if (telegramConfigured) {
      const telegramLabel = telegramOwnerState === "fallback" && !telegramLeaseEnabled
        ? "fallback (lease disabled)"
        : telegramOwnerState ?? (telegramHealthy ? "healthy" : "degraded")
      channelFindings.push(`telegram: ${telegramLabel}`)
      const telegramRetryAttempts = typeof telegramChannel.retryAttempts === "number" ? telegramChannel.retryAttempts : 0
      const telegramConflictStreak = typeof telegramChannel.conflictStreak === "number" ? telegramChannel.conflictStreak : 0
      if (telegramRetryAttempts > 0 || telegramConflictStreak > 0) {
        channelFindings.push(`telegram retries/conflicts: ${telegramRetryAttempts}/${telegramConflictStreak}`)
      }
      if (telegramPollingState === "retrying_conflict") {
        channelFindings.push("telegram ingress is down and retrying after Bot API conflicts")
      } else if (telegramPollingState === "retrying") {
        channelFindings.push("telegram ingress is down and retrying")
      }
      const telegramContractDegraded = !telegramHealthy
        || telegramOwnerState === "passive"
        || (telegramOwnerState === "fallback" && telegramLeaseEnabled)
        || telegramOwnerState === "stopped"
        || telegramPollingState === "retrying"
        || telegramPollingState === "retrying_conflict"
      if (telegramContractDegraded) {
        degradedChannels.push(`telegram:${telegramPollingState === "retrying_conflict" ? "retrying_conflict" : (telegramOwnerState ?? "degraded")}`)
      }
    }

    const discordChannel = channels.discord ?? {}
    if (discordChannel.configured === true) {
      const discordReady = discordChannel.ready === true
      channelFindings.push(`discord: ${discordReady ? "ready" : "not ready"}`)
      if (!discordReady) degradedChannels.push("discord")
    }

    const imessageChannel = channels.imessage ?? {}
    if (imessageChannel.configured === true) {
      const imessageConnected = imessageChannel.connected === true
      channelFindings.push(`imessage: ${imessageConnected ? "connected" : "disconnected"}`)
      const imessageReconnectAttempts = typeof imessageChannel.reconnectAttempts === "number"
        ? imessageChannel.reconnectAttempts
        : 0
      if (imessageReconnectAttempts > 0) {
        channelFindings.push(`imessage reconnect attempts: ${imessageReconnectAttempts}`)
      }
      if (!imessageConnected) degradedChannels.push("imessage")
    }

    const slackChannel = channels.slack ?? {}
    if (slackChannel.configured === true) {
      const slackConnected = slackChannel.connected === true
      channelFindings.push(`slack: ${slackConnected ? "connected" : "not connected"}`)
      if (!slackConnected) degradedChannels.push("slack")
    }

    if (channelHealthDegradedChannels.length > 0) {
      channelFindings.push(`alerting degraded channels: ${channelHealthDegradedChannels.join(", ")}`)
    }
    if (channelHealthMutedChannels.length > 0) {
      channelFindings.push(`muted known issues: ${channelHealthMutedChannels.join(", ")}`)
    }
    if (channelHealthLastEventChannel && channelHealthLastEventKind && channelHealthLastEventAt) {
      channelFindings.push(
        `last alert event: ${channelHealthLastEventChannel} ${channelHealthLastEventKind} at ${channelHealthLastEventAt}${channelHealthLastEventMuted ? " (muted)" : ""}`,
      )
    }
    if (channelHealthLastEventDetail) {
      channelFindings.push(`last alert detail: ${channelHealthLastEventDetail}`)
    }
    if (channelHealthLastEventMuted && channelHealthLastEventMuteReason) {
      channelFindings.push(`mute reason: ${channelHealthLastEventMuteReason}`)
    }

    if (channelFindings.length > 0) {
      const channelHealthDegraded = channelHealthOverall === "degraded" || degradedChannels.length > 0
      layers.push({
        layer: "channel-health",
        status: channelHealthDegraded ? "degraded" : "ok",
        detail: channelHealthDegraded
          ? `Channel contract degraded: ${channelHealthDegradedChannels.length > 0 ? channelHealthDegradedChannels.join(", ") : degradedChannels.join(", ")}`
          : "Channel runtime contracts healthy",
        findings: channelFindings,
      })
    }

    const channelHealFindings: string[] = []
    if (typeof channelHealRestartThreshold === "number") {
      channelHealFindings.push(`restart threshold: ${channelHealRestartThreshold} degraded checks`)
    }
    if (typeof channelHealCooldownMs === "number") {
      channelHealFindings.push(`restart cooldown: ${channelHealCooldownMs}ms`)
    }
    if (channelHealPolicies.length > 0) {
      channelHealFindings.push(`active heal policies: ${channelHealPolicies.join(", ")}`)
    }
    if (channelHealScheduled.length > 0) {
      channelHealFindings.push(`scheduled restarts: ${channelHealScheduled.join(", ")}`)
    }
    if (channelHealFailures.length > 0) {
      channelHealFindings.push(`last heal failures: ${channelHealFailures.join(" | ")}`)
    }
    if (channelHealManualRequired.length > 0) {
      channelHealFindings.push(`manual repair required: ${channelHealManualRequired.join(" | ")}`)
    }
    if (channelHealManualCommands.length > 0) {
      channelHealFindings.push(`manual repair commands: ${channelHealManualCommands.join(" | ")}`)
    }
    if (channelHealFindings.length > 0) {
      layers.push({
        layer: "channel-healing",
        status: channelHealScheduled.length > 0 || channelHealFailures.length > 0 || channelHealManualRequired.length > 0 ? "degraded" : "ok",
        detail: channelHealFailures.length > 0
          ? "Active channel heal policy has recent failures"
          : channelHealScheduled.length > 0
            ? "Channel heal policy has restart attempts queued/in flight"
            : channelHealManualRequired.length > 0
              ? "Channel heal policy requires manual operator repair"
              : channelHealPolicies.length > 0
                ? "Channel heal policy armed"
                : "Channel heal policy idle",
        findings: channelHealFindings,
      })
    }

    const callbackFindings: string[] = []
    if (typeof callbackTimeoutMs === "number") {
      callbackFindings.push(`timeout: ${callbackTimeoutMs}ms`)
    }
    if (callbackActiveCount > 0) {
      callbackFindings.push(`active traces: ${callbackActiveCount}`)
    }
    if (callbackActiveKinds.length > 0) {
      callbackFindings.push(`active kinds: ${callbackActiveKinds.join(", ")}`)
    }
    if (callbackActiveRoutes.length > 0) {
      callbackFindings.push(`active routes: ${callbackActiveRoutes.join(", ")}`)
    }
    if (callbackLastCompletedRoute && callbackLastCompletedAt) {
      callbackFindings.push(`last completed: ${callbackLastCompletedKind ?? "trace"} ${callbackLastCompletedRoute} at ${callbackLastCompletedAt}${callbackLastCompletedTraceId ? ` (${callbackLastCompletedTraceId})` : ""}`)
    }
    if (callbackLastFailedRoute && callbackLastFailedAt) {
      callbackFindings.push(`last failed: ${callbackLastFailedKind ?? "trace"} ${callbackLastFailedRoute} at ${callbackLastFailedAt}${callbackLastFailedTraceId ? ` (${callbackLastFailedTraceId})` : ""}`)
    }
    if (callbackLastFailedError) {
      callbackFindings.push(`failure error: ${callbackLastFailedError}`)
    }
    if (callbackLastTimedOutRoute && callbackLastTimedOutAt) {
      callbackFindings.push(`last timed out: ${callbackLastTimedOutKind ?? "trace"} ${callbackLastTimedOutRoute} at ${callbackLastTimedOutAt}${callbackLastTimedOutTraceId ? ` (${callbackLastTimedOutTraceId})` : ""}`)
    }
    if (callbackLastTimedOutError) {
      callbackFindings.push(`timeout error: ${callbackLastTimedOutError}`)
    }

    layers.push({
      layer: "operator-tracing",
      status: callbackLastTimedOutAt || callbackLastFailedAt ? "degraded" : callbackActiveCount > 0 ? "degraded" : "ok",
      detail: callbackLastTimedOutAt
        ? `Recent ${callbackLastTimedOutKind ?? "operator"} action timed out`
        : callbackLastFailedAt
          ? `Recent ${callbackLastFailedKind ?? "operator"} action failed`
          : callbackActiveCount > 0
            ? `Tracking ${callbackActiveCount} active operator trace${callbackActiveCount === 1 ? "" : "s"}`
            : "Operator command/callback ack tracing healthy",
      ...(callbackFindings.length > 0 ? { findings: callbackFindings } : {}),
    })

    // ── Layer 2: Error Log ──
    const errLines = tailFile(ERR_FILE, maxLines)
    const errPatterns = scanForPatterns(errLines)
    const hasErrors = errPatterns.some((p) => p.severity === "error")

    if (errLines.length === 0) {
      layers.push({ layer: "error-log", status: "ok", detail: "No error log or empty" })
    } else if (errPatterns.length === 0) {
      layers.push({ layer: "error-log", status: "ok", detail: `${errLines.length} lines scanned, no known failure patterns` })
    } else {
      layers.push({
        layer: "error-log",
        status: hasErrors ? "failed" : "degraded",
        detail: `${errPatterns.length} pattern(s) found in last ${maxLines} lines`,
        findings: errPatterns.map((p) => `[${p.severity}] ${p.label} ×${p.count}`),
      })
    }

    // ── Layer 3: Stdout Log ──
    const outLines = tailFile(LOG_FILE, maxLines)
    const lastStartup = outLines.findLast((l) => l.includes("[gateway] daemon started"))
    const fallbackActive = outLines.findLast((l) => l.includes("[gateway:fallback] activated"))
    const fallbackRecovered = outLines.findLast((l) => l.includes("recovered to primary"))
    const onFallback = fallbackActive && (!fallbackRecovered || outLines.indexOf(fallbackActive) > outLines.indexOf(fallbackRecovered))
    const replayLine = outLines.findLast((l) => l.includes("replayed unacked messages"))

    const stdoutFindings: string[] = []
    if (lastStartup) stdoutFindings.push(`last startup: ${lastStartup.slice(0, 120)}`)
    if (onFallback) stdoutFindings.push("⚠️ currently on fallback model")
    if (replayLine) stdoutFindings.push(`replay: ${replayLine.slice(0, 120)}`)

    layers.push({
      layer: "stdout-log",
      status: onFallback ? "degraded" : "ok",
      detail: `${outLines.length} lines scanned`,
      ...(stdoutFindings.length > 0 ? { findings: stdoutFindings } : {}),
    })

    // ── Layer 4: E2E Test ──
    let e2eOk = false
    if (gatewayMode === "redis_degraded") {
      layers.push({
        layer: "e2e-test",
        status: "skipped",
        detail: "Skipped: Redis event bridge is intentionally degraded in redis_degraded mode",
      })
    } else {
      try {
        execSync("joelclaw gateway test 2>/dev/null", { encoding: "utf-8", timeout: 10000 })
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 8000)))
        const eventsRaw = execSync("joelclaw gateway events 2>/dev/null", { encoding: "utf-8", timeout: 10000 })
        const events = JSON.parse(eventsRaw)
        // If test event was drained, totalCount should be 0 (or only non-test events)
        const testStuck = (events.result?.sessions ?? []).some((s: any) =>
          s.events?.some((e: any) => e.type === "test.gateway-e2e")
        )
        e2eOk = !testStuck
        layers.push({
          layer: "e2e-test",
          status: e2eOk ? "ok" : "failed",
          detail: e2eOk ? "Test event pushed and drained within 8s" : "Test event stuck in queue — session not draining",
        })
      } catch (e) {
        layers.push({ layer: "e2e-test", status: "failed", detail: `E2E test failed: ${e}` })
      }
    }

    // ── Layer 5: Model API ──
    let apiReachable = false
    try {
      const out = execSync(
        'curl -s -m 10 https://api.anthropic.com/v1/messages -H "x-api-key: test" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" -d "{}" 2>/dev/null',
        { encoding: "utf-8", timeout: 15000 }
      )
      apiReachable = out.includes("authentication_error")
      layers.push({
        layer: "model-api",
        status: apiReachable ? "ok" : "degraded",
        detail: apiReachable ? "Anthropic API reachable" : `Unexpected response: ${out.slice(0, 100)}`,
      })
    } catch (e) {
      layers.push({ layer: "model-api", status: "failed", detail: `API unreachable: ${e}` })
    }

    // ── Layer 6: Redis Direct ──
    try {
      const redis = yield* makeRedis()
      const queueLen = yield* Effect.tryPromise({
        try: () => redis.llen("joelclaw:events:gateway"),
        catch: (e) => new Error(`${e}`),
      })
      const streamLen = yield* Effect.tryPromise({
        try: () => redis.xlen("gateway:messages"),
        catch: () => new Error("xlen failed"),
      })
      yield* Effect.tryPromise({ try: () => redis.quit(), catch: () => {} })

      layers.push({
        layer: "redis-state",
        status: gatewayMode === "redis_degraded" ? "degraded" : "ok",
        detail: `event queue: ${queueLen}, message stream: ${streamLen}`,
      })
    } catch (e) {
      layers.push({
        layer: "redis-state",
        status: gatewayMode === "redis_degraded" ? "degraded" : "failed",
        detail: gatewayMode === "redis_degraded"
          ? `Redis query failed while daemon remained available in redis_degraded mode: ${e}`
          : `Redis query failed: ${e}`,
      })
    }

    // ── Reconciliation: stale watchdog entries vs current e2e health ──
    const e2eLayer = layers.find((layer) => layer.layer === "e2e-test")
    const errorLogLayer = layers.find((layer) => layer.layer === "error-log")
    const watchdogLabels = new Set(["watchdog-stuck", "watchdog-stuck-timeout", "watchdog-dead"])
    const errorLogHasOnlyWatchdogFindings =
      errPatterns.length > 0 &&
      errPatterns.every((pattern) => watchdogLabels.has(pattern.label))

    if (
      e2eLayer?.status === "ok" &&
      errorLogLayer?.status === "failed" &&
      errorLogHasOnlyWatchdogFindings
    ) {
      const note = "stale watchdog entries — e2e passing"
      errorLogLayer.status = "degraded"
      errorLogLayer.detail = `${errorLogLayer.detail}; ${note}`
      errorLogLayer.findings = [...(errorLogLayer.findings ?? []), note]
    }

    // ── Reconciliation: recovered errors — e2e passing means gateway recovered ──
    if (
      e2eLayer?.status === "ok" &&
      errorLogLayer?.status === "failed" &&
      !errorLogHasOnlyWatchdogFindings
    ) {
      const processOk = layers.find((l) => l.layer === "process")?.status === "ok"
      const redisOk = layers.find((l) => l.layer === "redis-state")?.status === "ok"
      if (processOk && redisOk) {
        const note = "error patterns found but gateway recovered — e2e/process/redis all passing"
        errorLogLayer.status = "degraded"
        errorLogLayer.detail = `${errorLogLayer.detail}; ${note}`
        errorLogLayer.findings = [...(errorLogLayer.findings ?? []), note]
      }
    }

    // ── Summary ──
    const failed = layers.filter((l) => l.status === "failed")
    const degraded = layers.filter((l) => l.status === "degraded")
    const allOk = failed.length === 0 && degraded.length === 0
    const healthy = failed.length === 0

    const nextActions: NextAction[] = []
    if (!allOk) {
      nextActions.push({ command: "joelclaw gateway restart", description: "Restart the gateway daemon" })
    }
    if (errPatterns.length > 0) {
      nextActions.push({
        command: "joelclaw gateway diagnose [--hours <hours>] [--lines <lines>]",
        description: "Re-run with wider window",
        params: {
          hours: { value: hours * 2, default: 1, description: "Hours to scan" },
          lines: { value: maxLines * 2, default: 100, description: "Max lines per source" },
        },
      })
    }
    nextActions.push(
      { command: "joelclaw gateway status", description: "Quick status check" },
      { command: "joelclaw gateway test", description: "E2E delivery test" },
    )
    if (hasErrors) {
      nextActions.push({
        command: "joelclaw otel search <query> [--hours <hours>]",
        description: "Search OTEL telemetry",
        params: {
          query: { value: "gateway", description: "Search query" },
          hours: { value: hours, default: 1 },
        },
      })
    }

    yield* Console.log(respond(
      "gateway diagnose",
      {
        timestamp: ts,
        window: `${hours}h`,
        healthy,
        summary: allOk
          ? "All layers healthy"
          : `${failed.length} failed, ${degraded.length} degraded`,
        layers,
        ...(errPatterns.length > 0 ? { errorPatterns: errPatterns } : {}),
      },
      nextActions,
      healthy,
    ))
  })
).pipe(Command.withDescription("Layer-by-layer health check (process → model → Redis)"))

// ── gateway review ──────────────────────────────────────────────────

const reviewHours = Options.integer("hours").pipe(
  Options.withDefault(1),
  Options.withDescription("How far back to review (hours, default: 1)"),
)

const reviewMaxExchanges = Options.integer("max").pipe(
  Options.withDefault(20),
  Options.withDescription("Max exchanges to return (default: 20)"),
)

function findLatestSessionFile(): string | null {
  try {
    const files = execSync(`ls -t "${SESSION_DIR}"/*.jsonl 2>/dev/null | head -1`, {
      encoding: "utf-8",
      timeout: 3000,
    }).trim()
    return files || null
  } catch {
    return null
  }
}

type SessionExchange = {
  ts: string
  role: "user" | "assistant"
  preview: string
  tools?: string[]
}

type SessionReview = {
  sessionFile: string
  sessionId: string
  windowHours: number
  totalEntries: number
  exchanges: SessionExchange[]
  compactions: number
  toolCallSummary: Record<string, number>
  errorLogHighlights: string[]
  stdoutHighlights: string[]
}

const gatewayReview = Command.make("review", { hours: reviewHours, max: reviewMaxExchanges }, ({ hours, max }) =>
  Effect.gen(function* () {
    const sessionFile = findLatestSessionFile()
    if (!sessionFile) {
      yield* Console.log(respondError(
        "gateway review",
        "No gateway session files found",
        "NO_SESSION",
        `Check ${SESSION_DIR} for .jsonl files. Gateway may not have run yet.`,
        [{ command: "joelclaw gateway restart", description: "Start the gateway" }],
      ))
      return
    }

    const sessionIdMatch = sessionFile.match(/([a-f0-9-]{36})\.jsonl$/)
    const sessionId = sessionIdMatch?.[1] ?? "unknown"

    // Parse the session JSONL for the time window
    const cutoffIso = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()

    // Write python script to temp file to avoid shell escaping issues on large JSONL
    let reviewData: SessionReview | null = null
    try {
      const tmpScript = `/tmp/joelclaw/gateway-review.py`
      const scriptContent = [
        `import json, sys`,
        `from collections import Counter`,
        ``,
        `cutoff = "${cutoffIso}"`,
        `exchanges = []`,
        `compactions = 0`,
        `tool_counts = Counter()`,
        `total = 0`,
        ``,
        `with open("${sessionFile}") as f:`,
        `    for line in f:`,
        `        total += 1`,
        `        try:`,
        `            obj = json.loads(line.strip())`,
        `            ts = obj.get("timestamp", "")`,
        `            if ts < cutoff:`,
        `                continue`,
        `            if obj.get("type") == "compaction":`,
        `                compactions += 1`,
        `                continue`,
        `            if obj.get("type") != "message":`,
        `                continue`,
        `            msg = obj.get("message", {})`,
        `            role = msg.get("role", "")`,
        `            if role not in ("user", "assistant"):`,
        `                continue`,
        `            content = msg.get("content", "")`,
        `            tools = []`,
        `            if isinstance(content, list):`,
        `                texts = []`,
        `                for c in content:`,
        `                    if isinstance(c, dict):`,
        `                        if c.get("type") == "text" and c.get("text"):`,
        `                            texts.append(c["text"])`,
        `                        elif c.get("type") == "toolCall":`,
        `                            name = c.get("name", "?")`,
        `                            tools.append(name)`,
        `                            tool_counts[name] += 1`,
        `                content = " ".join(texts)`,
        `            if not content and not tools:`,
        `                continue`,
        `            exchanges.append({`,
        `                "ts": ts[:19],`,
        `                "role": role,`,
        `                "preview": (content or "(tool calls only)")[:200],`,
        `                **({"tools": tools} if tools else {}),`,
        `            })`,
        `        except:`,
        `            pass`,
        ``,
        `exchanges = exchanges[-${max}:]`,
        ``,
        `json.dump({`,
        `    "totalEntries": total,`,
        `    "exchanges": exchanges,`,
        `    "compactions": compactions,`,
        `    "toolCallSummary": dict(tool_counts.most_common(10)),`,
        `}, sys.stdout)`,
      ].join("\n")

      const { writeFileSync, mkdirSync } = require("node:fs")
      mkdirSync("/tmp/joelclaw", { recursive: true })
      writeFileSync(tmpScript, scriptContent)

      const raw = execSync(`python3 "${tmpScript}"`, {
        encoding: "utf-8",
        timeout: 15000,
      })
      const parsed = JSON.parse(raw)

      // Get log highlights
      const errLines = tailFile(ERR_FILE, 50)
      const outLines = tailFile(LOG_FILE, 50)

      const errHighlights = errLines
        .filter((l) => KNOWN_ERR_PATTERNS.some((p) => p.pattern.test(l)))
        .slice(-5)
        .map((l) => l.slice(0, 200))

      const outHighlights = outLines
        .filter((l) =>
          l.includes("daemon started") ||
          l.includes("fallback") ||
          l.includes("replayed unacked") ||
          l.includes("response ready") ||
          l.includes("telegram] message received")
        )
        .slice(-10)
        .map((l) => l.slice(0, 200))

      reviewData = {
        sessionFile: sessionFile.replace(process.env.HOME ?? "", "~"),
        sessionId,
        windowHours: hours,
        totalEntries: parsed.totalEntries,
        exchanges: parsed.exchanges,
        compactions: parsed.compactions,
        toolCallSummary: parsed.toolCallSummary,
        errorLogHighlights: errHighlights,
        stdoutHighlights: outHighlights,
      }
    } catch (e) {
      yield* Console.log(respondError(
        "gateway review",
        `Failed to parse session: ${e}`,
        "PARSE_FAILED",
        "Session file may be corrupted or too large for the timeout.",
        [
          { command: "joelclaw gateway diagnose", description: "Run automated diagnostics instead" },
        ],
      ))
      return
    }

    if (!reviewData) return

    yield* Console.log(respond(
      "gateway review",
      reviewData,
      [
        {
          command: "joelclaw gateway review [--hours <hours>] [--max <max>]",
          description: "Adjust time window or exchange count",
          params: {
            hours: { value: hours * 2, default: 1, description: "Hours to review" },
            max: { value: max, default: 20, description: "Max exchanges" },
          },
        },
        { command: "joelclaw gateway diagnose", description: "Automated health check" },
        { command: "joelclaw gateway status", description: "Quick status" },
      ],
      true,
    ))
  })
).pipe(Command.withDescription("Recent session context (exchanges, tools, errors)"))

// ── Root gateway command ────────────────────────────────────────────

export const gatewayCmd = Command.make("gateway", {}, () =>
  Console.log(respond(
    "gateway",
    {
      description: "Redis event bridge between Inngest functions and pi sessions (ADR-0018). Per-session fan-out.",
      subcommands: {
        status: "joelclaw gateway status — Active sessions + queue depths",
        doctor: "joelclaw gateway doctor [--live] — PASS/FAIL daemon, source, transport, and real Telegram delivery",
        events: "joelclaw gateway events — Peek at all pending events",
        push: "joelclaw gateway push --type <type> [--payload JSON] — Push to all sessions",
        drain: "joelclaw gateway drain — Clear all event queues",
        test: "joelclaw gateway test — Push test event to all sessions",
        restart: "joelclaw gateway restart — Roll the pi session, clean Redis, restart daemon",
        enable: "joelclaw gateway enable — Re-enable launch agent and start daemon",
        channel: "joelclaw gateway channel {list|status|enable|disable} — Enable/disable runtime channels",
        stream: "joelclaw gateway stream — NDJSON stream of all gateway events (ADR-0058)",
        diagnose: "joelclaw gateway diagnose [--hours N] — Full diagnostic across all layers",
        review: "joelclaw gateway review [--hours N] — Recent session context (exchanges, tools, errors)",
        behavior: "joelclaw gateway behavior {add|list|promote|remove|apply|stats} — Control runtime behavior contract (ADR-0211)",
        "known-issues": "joelclaw gateway known-issues — List muted channels + reasons for health alert suppression",
        mute: "joelclaw gateway mute <channel> [--reason \"...\"] — Suppress alerting for a known channel issue",
        unmute: "joelclaw gateway unmute <channel> — Re-enable alerting for a muted channel",
      },
    },
    [
      { command: "joelclaw gateway doctor", description: "Glanceable daemon, source, and transport truth" },
      { command: "joelclaw gateway doctor --live", description: "Prove Telegram delivery with a platform message id" },
      { command: "joelclaw gateway status", description: "Check gateway health" },
      { command: "joelclaw gateway diagnose", description: "Full diagnostic (process → redis → model → delivery)" },
      { command: "joelclaw gateway review", description: "Recent session context (what happened?)" },
      { command: "joelclaw gateway behavior list", description: "Inspect active behavior contract + pending candidates" },
      { command: "joelclaw gateway channel list", description: "Inspect enabled/disabled channel state" },
      { command: "joelclaw gateway known-issues", description: "List muted channels that won't trigger alerts" },
      { command: "joelclaw gateway stream", description: "Stream all gateway events (NDJSON)" },
      { command: "joelclaw gateway test", description: "Push test event + verify" },
      { command: "joelclaw gateway restart", description: "Restart the gateway daemon" },
      { command: "joelclaw gateway enable", description: "Re-enable launch agent + start daemon" },
    ],
    true
  ))
).pipe(
  Command.withSubcommands([
    gatewayStatus,
    gatewayDoctor,
    gatewayEvents,
    gatewayPush,
    gatewayDrain,
    gatewayTest,
    gatewayKnownIssues,
    gatewayMute,
    gatewayUnmute,
    gatewayRestart,
    gatewayEnable,
    gatewayChannelCmd,
    gatewayStream,
    gatewayDiagnose,
    gatewayReview,
    gatewayBehaviorCmd,
  ])
)
