import { describe, expect, mock, spyOn, test } from "bun:test";
import * as telemetry from "../../observability/emit";
import { mkdir, rm } from "node:fs/promises";
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exportOtelEvents,
  isLocalSnapshotPathWithinRoot,
  isOtelCollectionMissing,
  parseTypesenseSnapshotSource,
  rotateOtel,
  stageTypesenseSnapshotForBackup,
  verifyAgentSessionCaptureBackups,
} from "./nas-backup";

describe("session audit configuration", () => {
  test("configured env hosts reach the audit without using event-host defaults", async () => {
    const previous = process.env.JOELCLAW_SESSION_AUDIT_HOSTS;
    const measured = spyOn(telemetry, "emitMeasuredOtelEvent").mockResolvedValue({} as never);
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const handler = (
      verifyAgentSessionCaptureBackups as unknown as {
        fn: (context: unknown) => Promise<unknown>;
      }
    ).fn;
    try {
      process.env.JOELCLAW_SESSION_AUDIT_HOSTS = " audit-host.example.test ";
      await handler({ event: { name: "manual", data: {} } });
      expect(measured).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ hosts: "audit-host.example.test" }),
        }),
        expect.any(Function),
      );
      expect(emit).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.JOELCLAW_SESSION_AUDIT_HOSTS;
      else process.env.JOELCLAW_SESSION_AUDIT_HOSTS = previous;
      mock.restore();
    }
  });
  test("unset or blank hosts log a skip without touching backup storage", async () => {
    const previous = process.env.JOELCLAW_SESSION_AUDIT_HOSTS;
    const emit = spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    const handler = (
      verifyAgentSessionCaptureBackups as unknown as {
        fn: (context: unknown) => Promise<unknown>;
      }
    ).fn;
    try {
      for (const value of [undefined, "   "]) {
        if (value === undefined) delete process.env.JOELCLAW_SESSION_AUDIT_HOSTS;
        else process.env.JOELCLAW_SESSION_AUDIT_HOSTS = value;
        const stepNames: string[] = [];
        const result = await handler({
          event: {
            name: "system/agent-session.capture-backup.requested",
            data: { hosts: "event-host.example.test" },
          },
          step: {
            run: async (name: string, operation: () => Promise<unknown>) => {
              stepNames.push(name);
              if (name !== "skip-unconfigured-session-audit") throw new Error("backup forbidden");
              return operation();
            },
          },
        });
        expect(result).toEqual({ status: "skipped", reason: "no audit hosts configured" });
        expect(stepNames).toEqual(["skip-unconfigured-session-audit"]);
      }
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: "system.agent_session.capture_backup.skipped",
        }),
      );
    } finally {
      if (previous === undefined) delete process.env.JOELCLAW_SESSION_AUDIT_HOSTS;
      else process.env.JOELCLAW_SESSION_AUDIT_HOSTS = previous;
      mock.restore();
    }
  });
});

describe("Typesense backup source", () => {
  test("defaults to the native local Typesense source", () => {
    expect(parseTypesenseSnapshotSource(undefined)).toBe("local");
    expect(parseTypesenseSnapshotSource(" local ")).toBe("local");
    expect(parseTypesenseSnapshotSource("k8s")).toBe("k8s");
    expect(() => parseTypesenseSnapshotSource("pod")).toThrow("Invalid TYPESENSE_SNAPSHOT_SOURCE");
  });

  test("allows the configured root only for root-level maintenance", () => {
    const root = "/tmp/typesense-native-snapshots";

    expect(isLocalSnapshotPathWithinRoot(root, root)).toBe(false);
    expect(isLocalSnapshotPathWithinRoot(root, root, true)).toBe(true);
    expect(isLocalSnapshotPathWithinRoot(`${root}/20260731`, root)).toBe(true);
    expect(isLocalSnapshotPathWithinRoot("/tmp/typesense-other/20260731", root, true)).toBe(false);
  });

  test("uses a native snapshot directory without kubectl staging", async () => {
    const root = `/tmp/typesense-native-backup-test-${crypto.randomUUID()}`;
    const snapshotPath = `${root}/snapshot`;
    const stagedPath = `${root}/stage`;

    try {
      await mkdir(snapshotPath, { recursive: true });
      await Bun.write(`${snapshotPath}/manifest.json`, "{}");

      const result = await stageTypesenseSnapshotForBackup(snapshotPath, stagedPath, "local");

      expect(result).toEqual({ path: snapshotPath, staged: false });
      expect(await Bun.file(`${snapshotPath}/manifest.json`).text()).toBe("{}");
      expect(await Bun.file(stagedPath).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("OTEL rotation", () => {
  const runRotation = async (response: Response, emitResult: "resolve" | "reject" = "resolve") => {
    const previousKey = process.env.TYPESENSE_API_KEY;
    const previousFetch = globalThis.fetch;
    const emit =
      emitResult === "reject"
        ? spyOn(telemetry, "emitOtelEvent").mockRejectedValue(new Error("telemetry down"))
        : spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    spyOn(telemetry, "emitMeasuredOtelEvent").mockImplementation((async (
      _input: unknown,
      run: () => Promise<unknown>,
    ) => run()) as never);
    const ran: string[] = [];
    const step = {
      run: async (id: string, fn: () => Promise<unknown>) => {
        ran.push(id);
        // The NAS steps touch real mounts; the rotation logic under test does not.
        if (id === "check-nas-mount" || id === "prepare-otel-dir") return undefined;
        return fn();
      },
    };
    const handler = (rotateOtel as unknown as { fn: (context: unknown) => Promise<unknown> }).fn;
    try {
      process.env.TYPESENSE_API_KEY = "test-key";
      globalThis.fetch = (async () => response) as unknown as typeof fetch;
      const result = await handler({ step }).then(
        (value) => ({ value, error: undefined as unknown }),
        (error: unknown) => ({ value: undefined, error }),
      );
      return { ...result, emit, ran };
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.TYPESENSE_API_KEY;
      else process.env.TYPESENSE_API_KEY = previousKey;
    }
  };

  test("skips with one warning when the Typesense OTEL collection is gone", async () => {
    try {
      const { value, error, emit, ran } = await runRotation(
        new Response('{"message":"Collection not found"}', { status: 404 }),
      );
      expect(error).toBeUndefined();
      expect(value).toMatchObject({
        skipped: "otel-collection-missing",
        collection: "otel_events",
      });
      expect(ran).not.toContain("delete-exported-otel-events");
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({ level: "warn", action: "system.rotate.otel.skipped" }),
      );
    } finally {
      mock.restore();
    }
  });

  test("still fails on other Typesense errors", async () => {
    try {
      const { value, error } = await runRotation(new Response("upstream down", { status: 503 }));
      expect(value).toBeUndefined();
      expect(String((error as Error).message)).toContain("(503)");
    } finally {
      mock.restore();
    }
  });

  test("a rejected warning does not fail the skip", async () => {
    try {
      const { value, error } = await runRotation(
        new Response('{"message":"Collection not found"}', { status: 404 }),
        "reject",
      );
      expect(error).toBeUndefined();
      expect(value).toMatchObject({ skipped: "otel-collection-missing" });
    } finally {
      mock.restore();
    }
  });

  test("replays an old memoized numeric export count", async () => {
    const previousKey = process.env.TYPESENSE_API_KEY;
    const previousFetch = globalThis.fetch;
    spyOn(telemetry, "emitOtelEvent").mockResolvedValue({} as never);
    spyOn(telemetry, "emitMeasuredOtelEvent").mockImplementation((async (
      _input: unknown,
      run: () => Promise<unknown>,
    ) => run()) as never);
    const step = {
      run: async (id: string, fn: () => Promise<unknown>) => {
        if (id === "check-nas-mount" || id === "prepare-otel-dir") return undefined;
        // A run in flight across the deploy memoized the old shape: a bare number.
        if (id === "export-otel-events") return 42;
        return fn();
      },
    };
    const handler = (rotateOtel as unknown as { fn: (context: unknown) => Promise<unknown> }).fn;
    try {
      process.env.TYPESENSE_API_KEY = "test-key";
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ num_deleted: 42 }), {
          status: 200,
        })) as unknown as typeof fetch;
      const value = await handler({ step });
      expect(value).toMatchObject({ exportedCount: 42, deletedCount: 42 });
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.TYPESENSE_API_KEY;
      else process.env.TYPESENSE_API_KEY = previousKey;
      mock.restore();
    }
  });
});

describe("OTEL export", () => {
  const withFetch = async <T>(responses: Response[], run: () => Promise<T>) => {
    const previousKey = process.env.TYPESENSE_API_KEY;
    const previousFetch = globalThis.fetch;
    let call = 0;
    process.env.TYPESENSE_API_KEY = "test-key";
    globalThis.fetch = (async () =>
      responses[Math.min(call++, responses.length - 1)]) as unknown as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.TYPESENSE_API_KEY;
      else process.env.TYPESENSE_API_KEY = previousKey;
    }
  };
  const fullPage = () =>
    new Response(
      JSON.stringify({
        hits: Array.from({ length: 250 }, (_, index) => ({ document: { id: `evt-${index}` } })),
      }),
      { status: 200 },
    );
  const emptyPage = () => new Response(JSON.stringify({ hits: [] }), { status: 200 });
  const missing = () => new Response('{"message":"Collection not found"}', { status: 404 });

  // Wrap the real createWriteStream so each test can wait for every archive
  // stream to close (its async open has finished either way) before asserting.
  const captureStreams = (hook?: (stream: fs.WriteStream) => void) => {
    const realCreate = fs.createWriteStream;
    const closed: Array<Promise<void>> = [];
    spyOn(fs, "createWriteStream").mockImplementation(((path: string, options: unknown) => {
      const stream = realCreate(path, options as never);
      closed.push(new Promise<void>((resolve) => stream.once("close", () => resolve())));
      hook?.(stream);
      return stream;
    }) as never);
    return {
      count: () => closed.length,
      settled: () => Promise.all(closed),
    };
  };
  const runExport = (responses: Response[], outputPath: string) =>
    withFetch(responses, () =>
      exportOtelEvents(0, outputPath).then(
        (value) => ({ value, error: undefined as unknown }),
        (error: unknown) => ({ value: undefined, error }),
      ),
    );
  const withDir = async (run: (outputPath: string) => Promise<void>) => {
    const dir = await mkdtemp(join(tmpdir(), "otel-export-"));
    try {
      await run(join(dir, "otel.jsonl"));
    } finally {
      mock.restore();
      await rm(dir, { recursive: true, force: true });
    }
  };

  test("a missing collection on the first page opens nothing and returns null", async () => {
    await withDir(async (outputPath) => {
      const streams = captureStreams();
      const { value, error } = await runExport([missing()], outputPath);
      expect(error).toBeUndefined();
      expect(value).toBeNull();
      expect(streams.count()).toBe(0);
      expect(existsSync(outputPath)).toBe(false);
    });
  });

  test("a complete export closes the archive and keeps it", async () => {
    await withDir(async (outputPath) => {
      const streams = captureStreams();
      const { value, error } = await runExport([fullPage(), emptyPage()], outputPath);
      await streams.settled();
      expect(error).toBeUndefined();
      expect(value).toBe(250);
      expect(existsSync(outputPath)).toBe(true);
    });
  });

  test("a failure after page 1 throws and removes the partial archive", async () => {
    await withDir(async (outputPath) => {
      const streams = captureStreams();
      const { error } = await runExport([fullPage(), missing()], outputPath);
      await streams.settled();
      expect(String((error as Error).message)).toContain("(404)");
      expect(streams.count()).toBe(1);
      expect(existsSync(outputPath)).toBe(false);
    });
  });

  test("matches only the export's own 404 status prefix", () => {
    expect(
      isOtelCollectionMissing(
        new Error('Typesense otel search failed (404): {"message":"Collection not found"}'),
      ),
    ).toBe(true);
    expect(
      isOtelCollectionMissing(
        new Error(
          'Typesense otel search failed (500): {"message":"saw (404): Collection not found"}',
        ),
      ),
    ).toBe(false);
  });

  test("a writer error after data was written removes the partial archive", async () => {
    await withDir(async (outputPath) => {
      let written = 0;
      const streams = captureStreams((stream) => {
        const realWrite = stream.write.bind(stream);
        stream.write = ((chunk: unknown, ...rest: unknown[]) => {
          written += 1;
          const accepted = (realWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
          // Fail the disk once data is on its way, while the next page is being fetched.
          if (written === 10) {
            process.nextTick(() => stream.destroy(new Error("ENOSPC: simulated")));
          }
          return accepted;
        }) as typeof stream.write;
      });
      const { error } = await runExport([fullPage(), emptyPage()], outputPath);
      await streams.settled();
      expect(written).toBeGreaterThan(10);
      expect(String((error as Error).message)).toContain("ENOSPC");
      expect(existsSync(outputPath)).toBe(false);
    });
  });

  test("an error while closing a fully written archive throws and removes it", async () => {
    await withDir(async (outputPath) => {
      const streams = captureStreams((stream) => {
        const target = stream as unknown as {
          _destroy: (error: Error | null, callback: (error?: Error | null) => void) => void;
        };
        const realDestroy = target._destroy.bind(stream);
        // The data flushes ("finish"), then closing the file descriptor fails.
        target._destroy = (error, callback) =>
          realDestroy(error, (closeError) =>
            callback(closeError ?? error ?? new Error("EIO: simulated close failure")),
          );
      });
      const { value, error } = await runExport([fullPage(), emptyPage()], outputPath);
      await streams.settled();
      expect(value).toBeUndefined();
      expect(String((error as Error).message)).toContain("EIO");
      expect(existsSync(outputPath)).toBe(false);
    });
  });

  test("a failure while the archive is still opening removes it once the open lands", async () => {
    await withDir(async (outputPath) => {
      const streams = captureStreams((stream) => {
        const target = stream as unknown as {
          _construct: (callback: (error?: Error | null) => void) => void;
        };
        const realConstruct = target._construct.bind(stream);
        // Hold the open back, as a slow disk does on macOS, so the page-2 failure and
        // its cleanup run before the file exists.
        target._construct = (callback) => {
          setTimeout(() => realConstruct(callback), 50);
        };
      });
      const { error } = await runExport([fullPage(), missing()], outputPath);
      await streams.settled();
      expect(String((error as Error).message)).toContain("(404)");
      expect(existsSync(outputPath)).toBe(false);
    });
  });
});
