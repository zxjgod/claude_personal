import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { localMessage } from "./fixtures/anthropic-message.mjs";
import { createWorktreeModelRoute } from "./portable-worktree-route.mjs";

const payload = {
  model: "requested-model",
  max_tokens: 4096,
  stream: true,
  messages: [{ role: "user", content: "private task prompt" }],
};
const live = {
  live: true,
  upstream: "https://relay.invalid/v1/messages",
  key: "fixture-private-key",
  model: "fixed-model",
  maxAttempts: 1,
  classify: () => "summary",
};

async function serve(t, options) {
  const route = createWorktreeModelRoute(options);
  const server = createServer(route.handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (input = payload, options = {}) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      ...options,
    });
  return { url, post, receipt: route.receipt };
}

test("defaults to local messages; readiness and token counting never enter the model handler", async (t) => {
  let handled = 0;
  const server = await serve(t, {
    classify: () => "seed",
    localReply({ payload }) {
      handled++;
      return localMessage(payload, "ok");
    },
    fetchImpl: () => assert.fail("Unexpected external fetch"),
  });
  assert.equal((await fetch(`${server.url}/`, { method: "HEAD" })).status, 204);
  const counted = await fetch(`${server.url}/v1/messages/count_tokens?beta=true`, {
    method: "POST",
    body: "{}",
  });
  assert.deepEqual(await counted.json(), { input_tokens: 1 });
  const answer = await server.post();
  assert.match(await answer.text(), /message_stop/);
  assert.equal(handled, 1);
  const r = server.receipt();
  assert.deepEqual(
    [r.head_requests, r.count_tokens_requests, r.local_model_requests, r.external_model_requests],
    [1, 1, 1, 0],
  );
  assert.equal(r.requests[0].forwarded, false);
  assert.equal(r.requests[0].response_model, payload.model);
});

test("pins model, preserves smaller budgets and headers allowlist, and reserves the last attempt before overlapping calls", async (t) => {
  let started, release;
  const entered = new Promise((ok) => {
    started = ok;
  });
  const gate = new Promise((ok) => {
    release = ok;
  });
  let count = 0;
  const server = await serve(t, {
    ...live,
    fetchImpl: async (url, init) => {
      count++;
      started();
      assert.equal(url.href, live.upstream);
      assert.equal(init.redirect, "error");
      assert.equal(init.headers["x-api-key"], live.key);
      assert.equal(init.headers.authorization, undefined);
      assert.equal(init.headers["x-other"], undefined);
      assert.equal(init.headers["anthropic-beta"], "test-beta");
      assert.deepEqual(JSON.parse(init.body), {
        ...payload,
        model: "fixed-model",
        max_tokens: 1234,
      });
      await gate;
      return new Response(localMessage({ model: "declared-model" }, "private output"), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const first = server.post(
    { ...payload, max_tokens: 1234 },
    {
      headers: {
        "anthropic-beta": "test-beta",
        authorization: "secret-main",
        "x-other": "private",
      },
    },
  );
  try {
    await entered;
    assert.equal((await (await server.post()).json()).error.message, "live_attempt_limit");
  } finally {
    release();
  }
  assert.match(await (await first).text(), /message_stop/);
  assert.equal(count, 1);
  const r = server.receipt();
  assert.equal(r.external_model_requests, 1);
  const [overlapping, rejected] = r.requests;
  assert(Date.parse(overlapping.started_at) <= Date.parse(rejected.started_at));
  assert(Date.parse(rejected.started_at) <= Date.parse(rejected.ended_at));
  assert(Date.parse(rejected.ended_at) <= Date.parse(overlapping.ended_at));
  assert(rejected.elapsed_ms > 0 && rejected.elapsed_ms <= overlapping.elapsed_ms);
  assert.deepEqual(
    r.requests.map((x) => [
      x.stage,
      x.cli_model,
      x.request_model,
      x.response_model,
      x.max_tokens,
      x.outcome,
    ]),
    [
      ["summary", "requested-model", "fixed-model", "declared-model", 1234, "completed"],
      ["summary", "requested-model", null, null, 4096, "live_attempt_limit"],
    ],
  );
  assert(!/private|secret/.test(JSON.stringify(r)));
});

test("rejects unknown stages and excessive caps before dispatch; failed upstream attempts still count", async (t) => {
  const server = await serve(t, {
    ...live,
    classify(input) {
      if (input.model === "other") throw Error("secret");
      return "draft_worker";
    },
    fetchImpl: () => {
      throw Error("network message with private token");
    },
  });
  for (const [input, code] of [
    [{ ...payload, max_tokens: 4097 }, "output_budget_out_of_range"],
    [{ ...payload, model: "other" }, "stage_rejected"],
    [payload, "model_transport_failed"],
    [payload, "live_attempt_limit"],
  ]) {
    assert.equal((await (await server.post(input)).json()).error.message, code);
  }
  assert.equal(server.receipt().external_model_requests, 1);
  assert.equal(
    server.receipt().requests.every((row) => row.response_model === null),
    true,
  );
  assert(!/private|secret/.test(JSON.stringify(server.receipt())));
});

test("the bound query deadline aborts upstream while the client connection stays open", async (t) => {
  const global = new AbortController();
  const firstStage = new AbortController();
  const nextStage = new AbortController();
  let active = firstStage.signal;
  let entered;
  const dispatched = new Promise((resolve) => {
    entered = resolve;
  });
  let attempts = 0;
  const server = await serve(t, {
    ...live,
    maxAttempts: 2,
    signal: global.signal,
    stageSignal: () => active,
    async fetchImpl(_url, { signal }) {
      if (++attempts === 1) {
        entered();
        await new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Stage signal did not cancel fetch")),
            1000,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      return new Response(localMessage(payload, "ready"), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const client = new AbortController();
  const pending = server.post(payload, { signal: client.signal });
  await dispatched;
  const [activeRow] = server.receipt().requests;
  assert(Number.isFinite(Date.parse(activeRow.started_at)));
  assert.equal(activeRow.ended_at, null);
  assert.equal(activeRow.elapsed_ms, null);
  active = nextStage.signal;
  firstStage.abort(new Error("earlier query expired"));
  assert.equal((await (await pending).json()).error.message, "aborted");
  assert.equal(client.signal.aborted, false);
  assert.equal(global.signal.aborted, false);
  assert.match(await (await server.post()).text(), /message_stop/);
  assert.deepEqual(
    server.receipt().requests.map((row) => row.outcome),
    ["aborted", "completed"],
  );
  const [aborted, completed] = server.receipt().requests;
  assert.equal(aborted.started_at, activeRow.started_at);
  for (const row of [aborted, completed]) {
    assert(Date.parse(row.ended_at) >= Date.parse(row.started_at));
    assert(Number.isFinite(row.elapsed_ms) && row.elapsed_ms > 0);
  }
  assert(Date.parse(completed.started_at) >= Date.parse(aborted.ended_at));
});

test("streams partial bytes to the CLI and aborts pending upstream work on client disconnect", async (t) => {
  let aborted;
  const stopped = new Promise((ok) => {
    aborted = ok;
  });
  const responseStarted =
    'event: message_start\r\ndata: {"type":"message_start","message":{"model":"seen"}}\r\n\r\n';
  const server = await serve(t, {
    ...live,
    fetchImpl: async (_url, { signal }) => {
      signal.addEventListener("abort", aborted, { once: true });
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(responseStarted));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const client = new AbortController();
  const response = await server.post(payload, { signal: client.signal });
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), responseStarted);
  client.abort();
  await Promise.race([
    stopped,
    new Promise((_, fail) => {
      const timer = setTimeout(() => fail(Error("Upstream was not aborted")), 2000);
      timer.unref();
    }),
  ]);
  // The abort reaction in the server may be queued immediately after fetch resolves.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.receipt().requests[0].response_model, "seen");
  assert.equal(server.receipt().requests[0].outcome, "aborted");
});

test("observes partial UTF-8 and multiline SSE intact; an absent gateway model remains unknown", async (t) => {
  const s =
    'event: message_start\ndata: {"type":"message_start",\ndata: "message":{}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"继续"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const parts = Array.from(Buffer.from(s), (byte) => Uint8Array.of(byte));
  const observed = [];
  const server = await serve(t, {
    ...live,
    onEvent({ event, stage }) {
      assert.equal(stage, "summary");
      observed.push(event);
    },
    fetchImpl: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  assert.equal(await (await server.post()).text(), s);
  assert.equal(observed[1].delta.text, "继续");
  assert.equal(server.receipt().requests[0].response_model, null);
});

for (const [failure, tail] of [
  ["invalid_provider_event", 'event: content_block_delta\ndata: {"type":\n\n'],
  ["provider_event_after_stop", 'event: message_delta\ndata: {"type":"message_delta"}\n\n'],
]) {
  test(`rejects ${failure} before publishing evidence from its chunk and allows a clean retry`, async (t) => {
    const completed = localMessage(payload, "Confirmed summary");
    const observed = [];
    let published = false;
    const server = await serve(t, {
      classify: () => "summary",
      localReply({ requestId }) {
        // Explicitly put the complete-looking response and invalid tail in one chunk.
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(completed + (requestId === 1 ? tail : "")));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
      onEvent({ event, requestId }) {
        observed.push([requestId, event.type]);
        if (event.type === "message_stop") {
          assert.equal(
            published,
            false,
            "A rejected attempt must not consume the accepted summary",
          );
          published = true;
        }
      },
    });
    await assert.rejects(async () => (await server.post()).text());
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(observed, []);
    assert.equal(published, false);
    assert.equal(await (await server.post()).text(), completed);
    assert.equal(published, true);
    assert.deepEqual(
      observed.filter(([, type]) => type === "message_stop"),
      [[2, "message_stop"]],
    );
    const receipt = server.receipt();
    assert.deepEqual(
      receipt.requests.map((request) => request.outcome),
      [failure, "completed"],
    );
    assert.equal(receipt.local_model_requests, 2);
    assert.equal(receipt.external_model_requests, 0);
  });
}

test("live requires an explicit HTTPS messages endpoint, fixed model, private key and positive cap", () => {
  for (const patch of [
    { upstream: "http://relay.invalid/v1/messages" },
    { upstream: "https://relay.invalid/v1/messages?key=x" },
    { upstream: "https://relay.invalid/v1/other" },
    { key: "" },
    { model: "" },
    { maxAttempts: 0 },
  ]) {
    assert.throws(
      () => createWorktreeModelRoute({ ...live, ...patch }),
      /invalid_live_endpoint|live_.*required/,
    );
  }
});
