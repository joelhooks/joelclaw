import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RedisEndpointError, resolveRedisEndpoint } from "@joelclaw/queue/src/redis-endpoint";

const cli = fileURLToPath(new URL("../../../cli/src/cli.ts", import.meta.url));
const workerDiagnose = new URL("../inngest/functions/check-gateway-health.ts", import.meta.url).href;
const workerRedis = new URL("./redis.ts", import.meta.url).href;
const info = "redis_version:7.0.0\r\nloading:0\r\n";
const eventId = "ba411e38-0aa1-4de4-a4f8-3d765d82c359";
const receipt = JSON.stringify({
  flowId: `notify:${eventId}`,
  correlationId: `socket-test:${eventId}`,
  platform: "gateway",
  platformMessageId: "fake-receipt",
  deliveryState: "confirmed",
  declaredActions: [],
  confirmedAt: "2026-01-01T00:00:00.000Z",
});

function fakeRedis() {
  const commands: string[][] = [];
  const connections = new Set<Socket>();
  let accepted = 0;
  const server = createServer((socket) => {
    accepted++;
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        const headerEnd = pending.indexOf("\r\n");
        if (headerEnd < 0) return;
        const count = Number(pending.subarray(1, headerEnd));
        const args: string[] = [];
        let cursor = headerEnd + 2;
        for (let i = 0; i < count; i++) {
          const lenEnd = pending.indexOf("\r\n", cursor);
          if (lenEnd < 0) return;
          const len = Number(pending.subarray(cursor + 1, lenEnd));
          const start = lenEnd + 2;
          cursor = start + len + 2;
          if (cursor > pending.length) return;
          args.push(pending.toString("utf8", start, start + len));
        }
        pending = pending.subarray(cursor);
        commands.push(args);
        const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
        switch (args[0]?.toUpperCase()) {
          case "CLIENT": socket.write("+OK\r\n"); break;
          case "INFO": socket.write(bulk(info)); break;
          case "PING": socket.write("+PONG\r\n"); break;
          case "KEYS":
          case "LRANGE":
          case "SMEMBERS": socket.write("*0\r\n"); break;
          case "LLEN":
          case "XLEN":
          case "EVAL":
          case "LPUSH":
          case "PUBLISH": socket.write(":1\r\n"); break;
          case "GET": socket.write(args[1]?.endsWith(eventId) ? bulk(receipt) : "$-1\r\n"); break;
          case "QUIT": socket.end("+OK\r\n"); break;
          default: socket.end("-ERR unexpected command\r\n");
        }
      }
    });
  });
  return {
    server,
    commands,
    get accepted() { return accepted; },
    close: async () => {
      for (const socket of connections) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function listen(server: Server, endpoint: string | { host: string; port: number }) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const ready = () => {
      server.off("error", reject);
      resolve();
    };
    if (typeof endpoint === "string") server.listen(endpoint, ready);
    else server.listen(endpoint, ready);
  });
}

async function run(args: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 40_000,
    killSignal: "SIGKILL",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`Child exited ${exitCode}:\n${stdout}\n${stderr}`);
  return stdout;
}

test("rejects invalid socket config and preserves legacy TCP defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "redis-endpoint-"));
  try {
    const file = join(dir, "not-a-socket");
    await writeFile(file, "not a socket");
    const invalid = [
      [{ REDIS_PATH: "" }, "empty-path"],
      [{ REDIS_PATH: "  " }, "empty-path"],
      [{ REDIS_PATH: "redis.sock" }, "relative-path"],
      [{ REDIS_PATH: join(dir, "missing.sock") }, "socket-unavailable"],
      [{ REDIS_PATH: file }, "not-a-socket"],
      [{ REDIS_PATH: dir }, "not-a-socket"],
      [{ REDIS_PATH: file, REDIS_HOST: "localhost", REDIS_PORT: "6379" }, "conflicting-endpoints"],
      [{ REDIS_PATH: file, REDIS_URL: "redis://localhost:6379" }, "conflicting-endpoints"],
    ] as const;
    for (const [env, code] of invalid) {
      try {
        resolveRedisEndpoint(env);
        throw new Error(`Expected refusal: ${code}`);
      } catch (error) {
        expect(error).toBeInstanceOf(RedisEndpointError);
        expect((error as RedisEndpointError).code).toBe(code);
        expect((error as Error).message).toContain("REDIS_PATH");
        if (code === "conflicting-endpoints") {
          for (const key of Object.keys(env)) expect((error as Error).message).toContain(key);
        }
      }
    }
    expect(resolveRedisEndpoint({})).toEqual({ kind: "tcp", host: "localhost", port: 6379 });
    expect(resolveRedisEndpoint({ REDIS_HOST: "example.invalid", REDIS_PORT: "1234", REDIS_URL: "redis://localhost:9000" }))
      .toEqual({ kind: "tcp", host: "example.invalid", port: 1234 });
    expect(resolveRedisEndpoint({ REDIS_PORT: "invalid", REDIS_URL: "redis://example.invalid:9000" }))
      .toEqual({ kind: "tcp", host: "localhost", port: 9000 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("worker and Redis-using callback subprocesses use only the configured Unix socket", async () => {
  const dir = await mkdtemp(join(tmpdir(), "redis-socket-"));
  const unix = fakeRedis();
  const tcp = fakeRedis();
  try {
    const path = join(dir, "redis.sock");
    await listen(unix.server, path);
    await listen(tcp.server, { host: "127.0.0.1", port: 0 });
    const address = tcp.server.address();
    if (!address || typeof address === "string") throw new Error("TCP trap has no port");

    // Divert any attempted Redis TCP connection to the local trap, including implicit defaults.
    // No HTTP requests or external diagnostics are allowed from these test subprocesses.
    const preload = join(dir, "isolated.ts");
    await writeFile(preload, `
      import net from "node:net";
      const connect = net.createConnection;
      net.createConnection = (options, ...args) =>
        connect(options?.path ? options : { host: "127.0.0.1", port: ${address.port} }, ...args);
      globalThis.fetch = async () => { throw new Error("HTTP disabled in Redis socket test"); };
    `);
    const shellArg = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(join(dir, "joelclaw"),
      `#!/bin/sh\nexec ${shellArg(process.execPath)} --no-env-file --preload ${shellArg(preload)} ${shellArg(cli)} "$@"\n`,
      { mode: 0o700 });
    for (const command of ["curl", "plutil", "launchctl", "pgrep", "tail"]) {
      await writeFile(join(dir, command), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    }
    const env = { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, NODE_ENV: "test" };
    const ping = `
      import { createRedisClient, getRedisClient } from ${JSON.stringify(workerRedis)};
      for (const redis of [getRedisClient(), createRedisClient({ lazyConnect: true }, "loopback")]) {
        try { console.log(await redis.ping()); } finally { redis.disconnect(); }
      }
    `;
    expect(await run(["--preload", preload, "-e", ping], env, dir)).toBe("PONG\nPONG\n");
    expect(tcp.accepted).toBe(2);
    expect(unix.accepted).toBe(0);
    const tcpCount = tcp.accepted;

    const socketEnv = { ...env, REDIS_PATH: path };
    expect(resolveRedisEndpoint(socketEnv)).toEqual({ kind: "socket", path });
    expect(await run(["--preload", preload, "-e", ping], socketEnv, dir)).toBe("PONG\nPONG\n");
    expect(unix.accepted).toBe(2);
    const cliArgs = ["--preload", preload, cli];
    expect(await run([...cliArgs, "loop", "status"], socketEnv, dir)).toContain("no loops in Redis");
    expect(
      await run(
        [...cliArgs, "notify", "send", "socket test", "--event-id", eventId],
        {
          ...socketEnv,
          JOELCLAW_GATEWAY_ENABLED: "1",
        },
        dir,
      ),
    ).toContain(eventId);
    expect(await run([...cliArgs, "notify", "wait", eventId, "--source", "socket-test", "--timeout", "1s"], socketEnv, dir))
      .toContain("fake-receipt");
    await run(["--preload", preload, "-e", `
      import { __checkGatewayHealthTestUtils } from ${JSON.stringify(workerDiagnose)};
      const result = __checkGatewayHealthTestUtils.diagnoseGateway();
      if (!result.result) throw new Error(JSON.stringify(result));
      for (const name of ["e2e-test", "redis-state"]) {
        if (!result.result.layers.some(layer => layer.layer === name && layer.status === "ok")) {
          throw new Error(JSON.stringify(result));
        }
      }
    `], socketEnv, dir);
    expect(unix.commands.some(([command]) => command === "keys")).toBe(true);
    expect(unix.commands.some(([command]) => command === "eval")).toBe(true);
    expect(unix.commands.some(([command, key]) => command === "get" && key?.endsWith(eventId))).toBe(true);
    expect(unix.commands.some(([command]) => command === "xlen")).toBe(true);
    expect(unix.commands.some(([command]) => command === "lpush")).toBe(true);
    expect(tcp.accepted - tcpCount).toBe(0);
  } finally {
    await Promise.all([unix.close(), tcp.close()]);
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);
