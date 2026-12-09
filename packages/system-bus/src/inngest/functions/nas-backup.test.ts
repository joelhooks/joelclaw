import { describe, expect, mock, spyOn, test } from "bun:test";
import * as telemetry from "../../observability/emit";
import { mkdir, rm } from "node:fs/promises";
import {
  isLocalSnapshotPathWithinRoot,
  parseTypesenseSnapshotSource,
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
