import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFrontConversationEnvelope } from "./channel-intelligence-garden";
import { scanFrontUnreplied } from "./channel-intelligence-todoist";

const TOKEN = "front-test-token-abcdef0123456789";
const ECHO = "fake-echoed-secret-ftok_9f8e7d6c5b4a";

type Call = { url: string; method: string; authorization: string | null };

function stubFront(calls: Call[], status = 200): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
    });
    if (status !== 200) return new Response(`{"error":"denied","echo":"${ECHO}"}`, { status });

    const path = new URL(url).pathname;
    if (path.startsWith("/conversations/search/")) {
      return Response.json({
        _results: [
          {
            id: "cnv_a",
            subject: "Can we talk Tuesday?",
            status: "unassigned",
            recipient: { name: "Ada Lovelace", handle: "ada@example.com" },
            last_message_at: 1_765_000_000,
            tags: [],
          },
          { id: "cnv_b", recipient: {}, last_message_at: 1_765_000_000 },
          { subject: "no id, dropped" },
        ],
      });
    }
    if (path === "/conversations/cnv_a") {
      return Response.json({
        id: "cnv_a",
        subject: "Can we talk Tuesday?",
        status: "archived",
        recipient: { name: "Ada Lovelace", handle: "ada@example.com" },
        last_message_at: 1_765_000_000,
      });
    }
    if (path === "/conversations/cnv_a/messages") {
      return Response.json({
        _results: [
          { id: "msg_1", created_at: 1_765_000_000, is_inbound: true, text: "hi" },
          { id: "msg_2", created_at: 1_765_000_600, is_inbound: false, text: "sure" },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const expectReadOnlyFront = (calls: Call[]) => {
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  expect(calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
  expect(calls.every((c) => c.url.startsWith("https://api2.frontapp.com/"))).toBe(true);
};

describe("channel-intelligence Front reads", () => {
  test("neither function shells out to the retired joelclaw CLI", () => {
    for (const file of ["./channel-intelligence-todoist.ts", "./channel-intelligence-garden.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).not.toContain('"joelclaw"');
      expect(source).not.toMatch(/\["email",\s*"(inbox|read)"/);
    }
  });

  test("todoist scan searches Front for unreplied open conversations and keeps candidate shape", async () => {
    const calls: Call[] = [];
    const candidates = await scanFrontUnreplied({ token: TOKEN, fetchImpl: stubFront(calls) });

    expectReadOnlyFront(calls);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(decodeURIComponent(url.pathname)).toBe("/conversations/search/is:open is:unreplied");
    expect(url.searchParams.get("limit")).toBe("50");

    expect(candidates).toEqual([
      {
        source: "email",
        sourceId: "cnv_a",
        subject: "Can we talk Tuesday?",
        from: "Ada Lovelace <ada@example.com>",
        date: new Date(1_765_000_000 * 1000).toISOString().slice(0, 10),
      },
      {
        source: "email",
        sourceId: "cnv_b",
        subject: "(no subject)",
        from: "unknown",
        date: new Date(1_765_000_000 * 1000).toISOString().slice(0, 10),
      },
    ]);
  });

  test("todoist scan fails clearly without a token and never calls Front", async () => {
    const calls: Call[] = [];
    await expect(scanFrontUnreplied({ token: undefined, fetchImpl: stubFront(calls) })).rejects.toThrow(
      "FRONT_API_TOKEN missing: channel-intelligence-todoist",
    );
    expect(calls).toEqual([]);
  });

  test("garden reads the conversation in the old envelope shape", async () => {
    const calls: Call[] = [];
    const envelope = await readFrontConversationEnvelope({
      conversationId: "cnv_a",
      token: TOKEN,
      fetchImpl: stubFront(calls),
    });

    expectReadOnlyFront(calls);
    expect(envelope).toEqual({
      ok: true,
      result: {
        conversation: {
          status: "archived",
          subject: "Can we talk Tuesday?",
          from: { name: "Ada Lovelace", email: "ada@example.com" },
        },
        messages: [
          { is_inbound: true, date: new Date(1_765_000_000 * 1000).toISOString() },
          { is_inbound: false, date: new Date(1_765_000_600 * 1000).toISOString() },
        ],
      },
    });
  });

  test("garden turns Front failures and a missing token into ok=false without the token", async () => {
    const denied = await readFrontConversationEnvelope({
      conversationId: "cnv_a",
      token: TOKEN,
      fetchImpl: stubFront([], 401),
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("front conversations/cnv_a HTTP 401");
    expect(denied.error).not.toContain(ECHO);
    expect(denied.error).not.toContain(TOKEN);

    const calls: Call[] = [];
    const missing = await readFrontConversationEnvelope({
      conversationId: "cnv_a",
      token: "",
      fetchImpl: stubFront(calls),
    });
    expect(missing).toEqual({
      ok: false,
      error: "FRONT_API_TOKEN missing: channel-intelligence-garden cannot read Front conversations",
    });
    expect(calls).toEqual([]);
  });
});
