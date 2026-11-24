import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export type RedisEndpoint =
  | { kind: "socket"; path: string }
  | { kind: "tcp"; host: string; port: number };

type RedisEndpointErrorCode =
  | "conflicting-endpoints"
  | "empty-path"
  | "relative-path"
  | "socket-unavailable"
  | "not-a-socket";

export class RedisEndpointError extends Error {
  constructor(readonly code: RedisEndpointErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RedisEndpointError";
  }
}

type RedisEnvironment = Readonly<Record<string, string | undefined>>;
type TcpEndpoint = Omit<Extract<RedisEndpoint, { kind: "tcp" }>, "kind">;

const DEFAULT_REDIS_PORT = 6379;
const TCP_ENV_KEYS = ["REDIS_HOST", "REDIS_PORT", "REDIS_URL"] as const;

function parsePort(raw: string | undefined): number | undefined {
  const parsed = Number.parseInt(raw?.trim() ?? "", 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

function parseUrlPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  try {
    return parsePort(new URL(raw).port);
  } catch {
    return undefined;
  }
}

function workerTcpEndpoint(env: RedisEnvironment): TcpEndpoint {
  return {
    host: env.REDIS_HOST ?? "localhost",
    port: parsePort(env.REDIS_PORT) ?? parseUrlPort(env.REDIS_URL) ?? DEFAULT_REDIS_PORT,
  };
}

/** Resolve the endpoint or throw RedisEndpointError before creating a client.
 * A caller may supply its historical TCP defaults; they apply only when REDIS_PATH is absent.
 */
export function resolveRedisEndpoint(
  env: RedisEnvironment = process.env,
  legacyTcpEndpoint: (env: RedisEnvironment) => TcpEndpoint = workerTcpEndpoint,
): RedisEndpoint {
  const path = env.REDIS_PATH;
  if (path === undefined) return { kind: "tcp", ...legacyTcpEndpoint(env) };

  if (!path.trim()) {
    throw new RedisEndpointError("empty-path", "REDIS_PATH is empty; unset it for TCP or set it to a Unix socket path.");
  }
  const conflicts = TCP_ENV_KEYS.filter((key) => env[key] !== undefined);
  if (conflicts.length) {
    throw new RedisEndpointError(
      "conflicting-endpoints",
      `REDIS_PATH cannot be set with ${conflicts.join(", ")}; unset the TCP settings to use the Unix socket.`,
    );
  }

  if (!isAbsolute(path)) {
    throw new RedisEndpointError("relative-path", "REDIS_PATH must be absolute so callbacks resolve the same Unix socket.");
  }

  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch (cause) {
    throw new RedisEndpointError(
      "socket-unavailable",
      "REDIS_PATH could not be accessed; make sure the Redis Unix socket exists and is accessible.",
      { cause },
    );
  }
  if (!info.isSocket()) {
    throw new RedisEndpointError("not-a-socket", "REDIS_PATH must point to a Unix socket, not a regular file or directory.");
  }
  return { kind: "socket", path };
}

export function redisConnectionOptions(endpoint: RedisEndpoint): { path: string } | TcpEndpoint {
  return endpoint.kind === "socket" ? { path: endpoint.path } : { host: endpoint.host, port: endpoint.port };
}
