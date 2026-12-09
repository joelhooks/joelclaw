import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cliEntry = fileURLToPath(new URL("../cli.ts", import.meta.url));
const eventId = "11111111-1111-4111-8111-111111111111";

function redisTrap() {
  const sockets = new Set<Socket>();
  const commands: string[][] = [];
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on("data", (data) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length) {
        const header = pending.indexOf("\r\n");
        if (header < 0) return;
        const count = Number(pending.toString("utf8", 1, header));
        const args: string[] = [];
        let cursor = header + 2;
        for (let i = 0; i < count; i++) {
          const end = pending.indexOf("\r\n", cursor);
          if (end < 0) return;
          const length = Number(pending.toString("utf8", cursor + 1, end));
          cursor = end + 2 + length + 2;
          if (cursor > pending.length) return;
          args.push(pending.toString("utf8", end + 2, cursor - 2));
        }
        pending = pending.subarray(cursor);
        commands.push(args);
        switch (args[0]?.toUpperCase()) {
          case "CLIENT":
            socket.write("+OK\r\n");
            break;
          case "INFO": {
            const info = "# Server\r\nredis_version:7.2.4\r\nloading:0\r\n";
            socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
            break;
          }
          case "EVAL":
            socket.write(":1\r\n");
            break;
          case "SMEMBERS":
            socket.write("-ERR simulated target resolution failure\r\n");
            break;
          case "QUIT":
            socket.end("+OK\r\n");
            break;
          default:
            socket.end("-ERR unexpected command\r\n");
        }
      }
    });
  });
  return {
    commands,
    get connections() {
      return connections;
    },
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No Redis trap port");
      return address.port;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function run(args: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(5_000),
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    proc.stdout.text(),
    proc.stderr.text(),
  ]);
  if (!stdout) throw new Error(`CLI exited ${code}: ${stderr}`);
  const envelope: unknown = JSON.parse(stdout);
  return { code, envelope };
}

test("real CLI refuses retired sends without touching Redis and opt-in keeps the legacy enqueue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "notify-retired-"));
  const redis = redisTrap();
  const events: unknown[] = [];
  const otel = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      events.push(await req.json());
      return new Response(null, { status: 204 });
    },
  });
  try {
    // The Linux CLI also imports launchd diagnostics. No binding exists in this fixture.
    await writeFile(join(dir, "plutil"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const port = await redis.listen();
    const env = {
      HOME: dir,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: String(port),
      OTEL_EMIT_URL: String(otel.url),
    };
    const send = [
      cliEntry,
      "notify",
      "send",
      "test message",
      "--kind",
      "receipt",
      "--source",
      "test-producer",
      "--event-id",
      eventId,
    ];
    const refused = await run(send, dir, env);
    expect(refused).toMatchObject({
      code: 1,
      envelope: {
        ok: false,
        error: { code: "GATEWAY_RETIRED", message: expect.stringContaining("removed on 10-02") },
        fix: expect.stringMatching(
          /owning desk over Rat King.*Only for messages addressed to Joel.*scripts\/message-shitrat\.mjs/,
        ),
      },
    });
    expect(redis.connections).toBe(0);
    expect(redis.commands).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        action: "channel.delivery.gateway_retired",
        source: "cli",
        success: false,
        metadata: { source: "test-producer", producer: "test-producer" },
      }),
    ]);

    const enabled = { ...env, JOELCLAW_GATEWAY_ENABLED: "1", OTEL_EVENTS_ENABLED: "false" };
    expect(await run(send, dir, enabled)).toMatchObject({
      code: 0,
      envelope: {
        ok: true,
        result: {
          deliveredTo: ["gateway"],
          queuedLists: ["joelclaw:events:gateway"],
          deduplicated: false,
        },
      },
    });
    const enqueue = redis.commands.find(([command]) => command?.toUpperCase() === "EVAL");
    expect(enqueue?.slice(1, 5)).toEqual([
      expect.stringContaining('redis.call("LPUSH"'),
      "2",
      `joelclaw:notify:idempotency:${eventId}`,
      "joelclaw:events:gateway",
    ]);
    expect(await run([...send, "--channel", "all"], dir, enabled)).toMatchObject({
      code: 1,
      envelope: { error: { code: "NOTIFY_TARGET_RESOLUTION_FAILED" } },
    });
    expect(await run([...send, "--context", "[]"], dir, enabled)).toMatchObject({
      code: 1,
      envelope: { error: { code: "INVALID_JSON" } },
    });
  } finally {
    await otel.stop(true);
    await redis.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 10_000);

test("notify send exits 1 even for an unfamiliar capability error code", async () => {
  const dir = fileURLToPath(new URL("../..", import.meta.url));
  const script = `
    import { mock } from "bun:test";
    import { Command } from "@effect/cli";
    import { BunContext, BunRuntime } from "@effect/platform-bun";
    import { Effect } from "effect";
    mock.module("./src/capabilities/runtime", () => ({
      executeCapabilityCommand: () => Effect.fail({ code: "FUTURE_NOTIFY_ERROR", message: "test failure" }),
    }));
    const { notifyCmd } = await import("./src/commands/notify");
    Command.run(notifyCmd, { name: "notify", version: "0" })(["bun", "notify", "send", "test", "--kind", "receipt"])
      .pipe(Effect.provide(BunContext.layer), BunRuntime.runMain);
  `;
  expect(await run(["-e", script], dir, {})).toMatchObject({
    code: 1,
    envelope: { ok: false, error: { code: "FUTURE_NOTIFY_ERROR" } },
  });
});
