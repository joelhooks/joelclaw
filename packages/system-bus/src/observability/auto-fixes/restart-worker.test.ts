import { afterEach, beforeEach, expect, test } from "bun:test";
import { restartWorker } from "./restart-worker";

const originalFetch = globalThis.fetch;
let originalToken: string | undefined;
let sentHeaders: Array<Record<string, string>> = [];

beforeEach(() => {
  originalToken = process.env.INNGEST_PROXY_TOKEN;
  sentHeaders = [];
  // A GraphQL error makes the handler bail out before it can run the restart CLI.
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentHeaders.push(init?.headers as Record<string, string>);
    return Response.json({ errors: [{ message: "synthetic stop" }] });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env.INNGEST_PROXY_TOKEN;
  else process.env.INNGEST_PROXY_TOKEN = originalToken;
});

async function probe(): Promise<Array<Record<string, string>>> {
  const result = await restartWorker({} as never);
  expect(result).toEqual({ fixed: false, detail: "active-run probe failed: synthetic stop" });
  return sentHeaders;
}

test("sends the proxy token on the active-run probe when set", async () => {
  process.env.INNGEST_PROXY_TOKEN = "synthetic-proxy-test";
  expect(await probe()).toEqual([{
    "Content-Type": "application/json",
    "X-Inngest-Proxy-Token": "synthetic-proxy-test",
  }]);
});

for (const [label, value] of [["unset", undefined], ["empty", ""]] as const) {
  test(`omits the proxy token when it is ${label}`, async () => {
    if (value === undefined) delete process.env.INNGEST_PROXY_TOKEN;
    else process.env.INNGEST_PROXY_TOKEN = value;
    expect(await probe()).toEqual([{ "Content-Type": "application/json" }]);
  });
}
