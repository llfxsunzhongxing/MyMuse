import assert from "node:assert/strict";
import test from "node:test";
import { fetchWithNetworkRetry, isNetworkFetchError } from "../src/fetch-retry.ts";

test("transient read failures retry and a later response is returned", async () => {
  let calls = 0;
  const response = await fetchWithNetworkRetry("http://localhost/api/test", undefined, {
    delays: [0, 0],
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new TypeError("Failed to fetch");
      return new Response("ok");
    },
  });
  assert.equal(await response.text(), "ok");
  assert.equal(calls, 3);
});

test("aborted reads never retry", async () => {
  let calls = 0;
  const aborted = new DOMException("Aborted", "AbortError");
  await assert.rejects(
    fetchWithNetworkRetry("http://localhost/api/test", undefined, {
      delays: [0, 0],
      fetchImpl: async () => {
        calls += 1;
        throw aborted;
      },
    }),
    (error: unknown) => error === aborted,
  );
  assert.equal(calls, 1);
});

test("only transient fetch failures are identified as silent network failures", () => {
  assert.equal(isNetworkFetchError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkFetchError(new TypeError("Load failed")), true);
  assert.equal(isNetworkFetchError(new Error("HTTP 500")), false);
  assert.equal(isNetworkFetchError(new DOMException("Aborted", "AbortError")), false);
});
