import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const { readFrontConversation, mapFrontConversationPayload } = await import("./conversation-annotate");

const TOKEN = "front-test-token-abcdef0123456789";

type Call = { url: string; method: string; authorization: string | null };

function stubFront(calls: Call[], overrides: { conversationStatus?: number } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
    });
    const path = new URL(url).pathname;
    if (path === "/conversations/cnv_123") {
      if (overrides.conversationStatus) {
        return new Response("unauthorized", { status: overrides.conversationStatus });
      }
      return Response.json({
        id: "cnv_123",
        subject: "Contract question",
        status: "unassigned",
        recipient: { name: "Ada Lovelace", handle: "ada@example.com" },
        last_message_at: 1_765_000_000,
        tags: [{ name: "vip" }, { name: "billing" }],
      });
    }
    if (path === "/conversations/cnv_123/messages") {
      return Response.json({
        _results: [
          {
            id: "msg_1",
            created_at: 1_765_000_000,
            is_inbound: true,
            text: "Hi, can you look at the contract? https://example.com/doc",
            recipients: [{ role: "from", name: "Ada Lovelace", handle: "ada@example.com" }],
            attachments: [{ id: "fil_1", filename: "contract.pdf", content_type: "application/pdf", size: 1234 }],
          },
          {
            id: "msg_2",
            created_at: 1_765_000_600,
            is_inbound: false,
            body: "On it.",
            author: { first_name: "Joel", last_name: "Hooks", email: "joel@example.com" },
            attachments: [],
          },
        ],
        _pagination: {},
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("readFrontConversation", () => {
  test("annotate source no longer shells out to the retired joelclaw email CLI", () => {
    const source = readFileSync(new URL("./conversation-annotate.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/node:child_process/);
    expect(source).not.toMatch(/execSync\(|spawnSync\(|spawn\(/);
    expect(source).not.toMatch(/joelclaw email read --id/);
  });

  test("reads via Front API with the env token, GET only, never spawning joelclaw", async () => {
    const calls: Call[] = [];
    const payload = await readFrontConversation({
      conversationId: "cnv_123",
      token: TOKEN,
      fetchImpl: stubFront(calls),
    });

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/conversations/cnv_123",
      "/conversations/cnv_123/messages",
    ]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(calls.every((c) => c.url.startsWith("https://api2.frontapp.com/"))).toBe(true);

    expect(payload.conversation).toEqual({
      id: "cnv_123",
      subject: "Contract question",
      status: "unassigned",
      from: { name: "Ada Lovelace", email: "ada@example.com" },
      date: new Date(1_765_000_000 * 1000).toISOString().slice(0, 10),
      tags: ["vip", "billing"],
    });
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[0]).toEqual({
      id: "msg_1",
      from: { name: "Ada Lovelace", email: "ada@example.com" },
      date: new Date(1_765_000_000 * 1000).toISOString(),
      is_inbound: true,
      body: "Hi, can you look at the contract? https://example.com/doc",
      attachments: [{
        id: "fil_1",
        name: "contract.pdf",
        content_type: "application/pdf",
        size: 1234,
        source_url: null,
      }],
    });
    expect(payload.messages[1]?.from).toEqual({ name: "Joel Hooks", email: "joel@example.com" });
    expect(payload.attachment_summary).toEqual({ total: 1, cached: 0, metadata_only: 1, cache_errors: 0 });
    expect(payload.cache?.source).toBe("front");
    expect(payload.fetched_at).toBeTruthy();
  });

  test("missing token fails clearly without calling Front", async () => {
    const calls: Call[] = [];
    await expect(
      readFrontConversation({ conversationId: "cnv_123", token: "  ", fetchImpl: stubFront(calls) }),
    ).rejects.toThrow("FRONT_API_TOKEN missing");
    expect(calls).toEqual([]);
  });

  test("Front HTTP errors never include the token", async () => {
    const error = await readFrontConversation({
      conversationId: "cnv_123",
      token: TOKEN,
      fetchImpl: stubFront([], { conversationStatus: 401 }),
    }).then(() => null, (e: unknown) => e as Error);

    expect(error?.message).toContain("401");
    expect(error?.message).not.toContain(TOKEN);
  });

  test("errors carry only endpoint and status, never the upstream body", async () => {
    const ECHO = "fake-echoed-secret-ftok_9f8e7d6c5b4a";
    const echoing = (status: number, failPath: string): typeof fetch =>
      (async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname;
        if (path === failPath) {
          return new Response(`{"error":"denied","token":"${ECHO}"}`, { status });
        }
        if (path === "/conversations/cnv_123") return Response.json({ id: "cnv_123" });
        return Response.json({ _results: [] });
      }) as typeof fetch;

    for (const failPath of ["/conversations/cnv_123", "/conversations/cnv_123/messages"]) {
      for (const status of [401, 403, 500]) {
        const error = await readFrontConversation({
          conversationId: "cnv_123",
          token: TOKEN,
          fetchImpl: echoing(status, failPath),
        }).then(() => null, (e: unknown) => e as Error);

        expect(error?.message).toBe(`front ${failPath.slice(1)} HTTP ${status}`);
        expect(error?.message).not.toContain(ECHO);
        expect(error?.message).not.toContain(TOKEN);
      }
    }

    const network = await readFrontConversation({
      conversationId: "cnv_123",
      token: TOKEN,
      fetchImpl: (async () => {
        throw new Error(`socket closed ${ECHO}`);
      }) as unknown as typeof fetch,
    }).then(() => null, (e: unknown) => e as Error);
    expect(network?.message).toBe("front conversations/cnv_123 request failed");
  });

  test("mapper fills CLI defaults for sparse Front records", () => {
    const payload = mapFrontConversationPayload({ id: "cnv_x" }, [{ attachments: [{}] }], "2026-01-01T00:00:00.000Z");
    expect(payload.conversation.subject).toBe("(no subject)");
    expect(payload.conversation.status).toBe("unknown");
    expect(payload.conversation.from).toEqual({ name: "", email: "unknown" });
    expect(payload.messages[0]?.id).toBe("msg_unknown");
    expect(payload.messages[0]?.from).toEqual({ name: "unknown", email: "unknown" });
    expect(payload.messages[0]?.attachments[0]?.id).toBe("msg_unknown-att-0");
    expect(payload.messages[0]?.attachments[0]?.name).toBe("attachment-0.bin");
    expect(payload.fetched_at).toBe("2026-01-01T00:00:00.000Z");
  });
});
