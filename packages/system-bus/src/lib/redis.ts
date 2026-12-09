import { redisConnectionOptions, resolveRedisEndpoint } from "@joelclaw/queue/src/redis-endpoint";
import Redis, { type RedisOptions } from "ioredis";

let redisClient: Redis | null = null;

type ClientOptions = Omit<RedisOptions, "host" | "port" | "path" | "Connector">;

/** Use loopback only for callers whose pre-REDIS_PATH endpoint was fixed to localhost:6379. */
export function createRedisClient(options: ClientOptions, legacyTcpMode?: "loopback"): Redis {
  const endpoint = resolveRedisEndpoint(
    process.env,
    legacyTcpMode === "loopback" ? () => ({ host: "localhost", port: 6379 }) : undefined,
  );
  return new Redis({ ...options, ...redisConnectionOptions(endpoint) });
}

export function getRedisClient(): Redis {
  if (redisClient) return redisClient;

  const isTest = process.env.NODE_ENV === "test" || process.env.BUN_TEST === "1";
  redisClient = createRedisClient({
    lazyConnect: true,
    retryStrategy: isTest ? () => null : undefined,
  });
  redisClient.on("error", () => {});

  return redisClient;
}

export function getRedis(): Redis {
  return getRedisClient();
}

export async function isAlertSuppressed(category: string): Promise<boolean> {
  const redis = await getRedisClient();
  const val = await redis.get(`alerts:suppress:${category}`);
  return val === "1" || val === "true";
}
