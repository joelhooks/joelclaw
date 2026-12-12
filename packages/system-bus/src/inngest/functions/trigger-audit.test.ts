import { afterEach, beforeEach, expect, test } from "bun:test";
import { getRegisteredFunctions } from "./trigger-audit";

const originalFetch = globalThis.fetch;
let originalToken: string | undefined;
let sentHeaders: Array<Record<string, string>> = [];

beforeEach(() => {
  originalToken = process.env.INNGEST_PROXY_TOKEN;
  sentHeaders = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentHeaders.push(init?.headers as Record<string, string>);
    return Response.json({ data: { apps: [] } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.INNGEST_PROXY_TOKEN;
  else process.env.INNGEST_PROXY_TOKEN = originalToken;
});

test("sends the proxy token on GraphQL reads when set", async () => {
  process.env.INNGEST_PROXY_TOKEN = "synthetic-proxy-test";
  await getRegisteredFunctions("synthetic-app");
  expect(sentHeaders.length).toBeGreaterThan(0);
  for (const headers of sentHeaders) {
    expect(headers).toEqual({
      "Content-Type": "application/json",
      "X-Inngest-Proxy-Token": "synthetic-proxy-test",
    });
  }
});

for (const [label, value] of [["unset", undefined], ["empty", ""]] as const) {
  test(`omits the proxy token when it is ${label}`, async () => {
    if (value === undefined) delete process.env.INNGEST_PROXY_TOKEN;
    else process.env.INNGEST_PROXY_TOKEN = value;
    await getRegisteredFunctions("synthetic-app");
    expect(sentHeaders.length).toBeGreaterThan(0);
    for (const headers of sentHeaders) {
      expect(headers).toEqual({ "Content-Type": "application/json" });
    }
  });
}
