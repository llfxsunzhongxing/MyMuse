import assert from "node:assert/strict";
import test from "node:test";
import {
  accessCode,
  fetchWithNetworkRetry,
  isNetworkFetchError,
  withDeadline,
} from "../src/fetch-retry.ts";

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

test("only a transient GET may repeat, cancelling its backoff prevents another request", async () => {
  for (const [method, error] of [
    ["GET", Error("logic failure")],
    ["POST", new TypeError("Network request failed")],
  ] as const) {
    let n = 0;
    await assert.rejects(
      fetchWithNetworkRetry(
        "https://local.invalid",
        { method },
        {
          delays: [1, 1],
          fetchImpl: async () => {
            n++;
            throw error;
          },
        },
      ),
    );
    assert.equal(n, 1);
  }
  const parent = new AbortController();
  let calls = 0;
  const job = fetchWithNetworkRetry(
    "https://local.invalid",
    { signal: parent.signal },
    {
      delays: [60000],
      fetchImpl: async () => {
        calls++;
        throw new TypeError("Network request failed");
      },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 2));
  parent.abort();
  await assert.rejects(job, { name: "AbortError" });
  assert.equal(calls, 1);
  await assert.rejects(
    fetchWithNetworkRetry(
      "https://local.invalid",
      { signal: parent.signal },
      {
        fetchImpl: async () => {
          calls++;
          return new Response();
        },
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
});
test("phone requests terminate even if native transport ignores abort, and obsolete reads cannot win", async () => {
  let stopped = 0;
  await assert.rejects(
    withDeadline(
      (signal) =>
        new Promise<never>(() => {
          signal.addEventListener("abort", () => stopped++);
        }),
      10,
    ),
    { name: "TimeoutError" },
  );
  assert.equal(stopped, 1);
  const cancel = new AbortController();
  const job = withDeadline(() => new Promise<never>(() => {}), 30000, cancel.signal);
  cancel.abort();
  await assert.rejects(job, { name: "AbortError" });
  assert.equal(await withDeadline(async () => "new", 300), "new");
});
test("only grouped USB digits are normalized; passphrases remain verbatim", () => {
  assert.equal(accessCode("００１２ ３４５６ ７８９０"), "001234567890");
  assert.equal(accessCode("0000  1234  5678\n"), "000012345678");
  assert.equal(accessCode("  test pass "), "  test pass ");
  assert.equal(accessCode("１２ ３"), "１２ ３");
});
