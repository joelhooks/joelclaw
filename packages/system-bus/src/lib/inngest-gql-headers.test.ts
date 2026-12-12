import { afterEach, beforeEach, expect, test } from "bun:test";
import { inngestGqlHeaders } from "./inngest-gql-headers";

let originalToken: string | undefined;
beforeEach(() => {
  originalToken = process.env.INNGEST_PROXY_TOKEN;
});
afterEach(() => {
  if (originalToken === undefined) delete process.env.INNGEST_PROXY_TOKEN;
  else process.env.INNGEST_PROXY_TOKEN = originalToken;
});

test("reads the optional proxy token at call time", () => {
  process.env.INNGEST_PROXY_TOKEN = "synthetic-proxy-test";
  expect(inngestGqlHeaders()).toEqual({
    "Content-Type": "application/json",
    "X-Inngest-Proxy-Token": "synthetic-proxy-test",
  });

  process.env.INNGEST_PROXY_TOKEN = "synthetic-proxy-rotated";
  expect(inngestGqlHeaders()["X-Inngest-Proxy-Token"]).toBe("synthetic-proxy-rotated");
});

test("omits the proxy header when the token is unset", () => {
  delete process.env.INNGEST_PROXY_TOKEN;
  expect(inngestGqlHeaders()).toEqual({ "Content-Type": "application/json" });
});

test("omits the proxy header when the token is empty", () => {
  process.env.INNGEST_PROXY_TOKEN = "";
  expect(inngestGqlHeaders()).toEqual({ "Content-Type": "application/json" });
});
