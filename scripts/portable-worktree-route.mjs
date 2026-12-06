import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkLiveOutputBudget } from "./portable-summary-evaluate.mjs";

const maxBytes = 24 * 1024 * 1024;
const modelId = /^[\w.:/-]{1,120}$/;

function requireRoute(condition, code) {
  if (!condition) throw new RouteError(code);
}

class RouteError extends Error {}

async function readPayload(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    requireRoute(length <= maxBytes, "request_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RouteError("invalid_request_json");
  }
}

// Inspect SSE records without decoding/re-encoding the bytes sent to the CLI.
// A UTF-8 character or record boundary may straddle any upstream chunk.
function observeStream(observe, signal) {
  const decoder = new TextDecoder();
  let pending = "";
  let stopped = false;
  let providerError = false;
  function inspect(chunk, finished) {
    signal.throwIfAborted();
    pending += decoder.decode(chunk, { stream: !finished });
    const records = pending.split(/\r?\n\r?\n/);
    pending = records.pop();
    requireRoute(Buffer.byteLength(pending) <= maxBytes, "provider_event_too_large");
    if (finished && pending.trim()) records.push(pending);
    const events = [];
    let nextStopped = stopped;
    let nextProviderError = providerError;
    for (const record of records) {
      const data = record
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data || data === "[DONE]") continue;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        throw new RouteError("invalid_provider_event");
      }
      requireRoute(event && typeof event.type === "string", "invalid_provider_event");
      requireRoute(!nextStopped || event.type === "ping", "provider_event_after_stop");
      nextStopped ||= event.type === "message_stop";
      nextProviderError ||= event.type === "error";
      events.push(event);
    }
    if (finished) requireRoute(nextStopped || nextProviderError, "incomplete_provider_stream");
    stopped = nextStopped;
    providerError = nextProviderError;
    // Publish only after all complete records in the chunk are valid. A
    // rejected chunk is never delivered, even if it appeared to end first.
    for (const event of events) {
      signal.throwIfAborted();
      observe(event);
    }
  }
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      try {
        inspect(chunk, false);
        done(null, chunk);
      } catch (error) {
        done(error);
      }
    },
    flush(done) {
      try {
        inspect(undefined, true);
        done();
      } catch (error) {
        done(error);
      }
    },
  });
  return { stream, outcome: () => (providerError ? "provider_stream_error" : "completed") };
}

// The runner owns stage authorization and evidence. This router owns the relay
// credential, all paid attempts (including failed attempts) and transport data.
export function createWorktreeModelRoute({
  live = false,
  model,
  upstream,
  key,
  maxAttempts,
  signal,
  stageSignal,
  classify,
  localReply,
  onEvent,
  fetchImpl = fetch,
}) {
  requireRoute(typeof classify === "function", "stage_classifier_required");
  let endpoint;
  if (live) {
    requireRoute(
      live === true && typeof model === "string" && modelId.test(model),
      "live_model_required",
    );
    requireRoute(typeof key === "string" && key.length && !/[\r\n]/.test(key), "live_key_required");
    requireRoute(
      Number.isSafeInteger(maxAttempts) && maxAttempts > 0,
      "live_attempt_limit_required",
    );
    try {
      endpoint = new URL(upstream);
    } catch {
      throw new RouteError("invalid_live_endpoint");
    }
    requireRoute(
      endpoint.protocol === "https:" &&
        endpoint.pathname.endsWith("/v1/messages") &&
        !endpoint.username &&
        !endpoint.password &&
        !endpoint.search &&
        !endpoint.hash,
      "invalid_live_endpoint",
    );
  } else {
    requireRoute(typeof localReply === "function", "local_handler_required");
  }
  const requests = [];
  const counters = {
    head_requests: 0,
    count_tokens_requests: 0,
    local_model_requests: 0,
    external_model_requests: 0,
  };
  const safeModel = (value) =>
    typeof value === "string" && modelId.test(value) && (!key || !value.includes(key))
      ? value
      : null;
  async function handle(request, response) {
    const started = performance.now();
    const path = request.url?.split("?", 1)[0];
    let row;
    if (request.method === "POST" && path === "/v1/messages") {
      row = {
        request_id: requests.length + 1,
        started_at: new Date().toISOString(),
        ended_at: null,
        elapsed_ms: null,
        stage: null,
        cli_model: null,
        max_tokens: null,
        forwarded: false,
        request_model: null,
        response_model: null,
        stop_reason: null,
        outcome: "pending",
      };
      requests.push(row);
    }
    const disconnect = new AbortController();
    let cancelled = signal ? AbortSignal.any([signal, disconnect.signal]) : disconnect.signal;
    const abort = () => {
      if (!response.writableFinished) disconnect.abort();
    };
    response.once("close", abort);
    try {
      cancelled.throwIfAborted();
      if (request.method === "HEAD" && path === "/") {
        counters.head_requests++;
        response.writeHead(204).end();
        return;
      }
      if (
        request.method !== "POST" ||
        !["/v1/messages", "/v1/messages/count_tokens"].includes(path)
      ) {
        response.writeHead(404).end();
        return;
      }
      // Capture the owning query's cancellation at ingress. The runner can
      // advance to its next CLI process while an earlier worker request is pending.
      if (path === "/v1/messages" && stageSignal) {
        const current = stageSignal();
        if (current) cancelled = AbortSignal.any([cancelled, current]);
        cancelled.throwIfAborted();
      }
      const payload = await readPayload(request);
      if (path.endsWith("/count_tokens")) {
        counters.count_tokens_requests++;
        response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
        return;
      }
      row.cli_model = safeModel(payload?.model);
      requireRoute(
        payload?.stream === true && Array.isArray(payload.messages),
        "streaming_messages_required",
      );
      try {
        checkLiveOutputBudget(payload.max_tokens);
      } catch {
        throw new RouteError("output_budget_out_of_range");
      }
      row.max_tokens = payload.max_tokens;
      try {
        row.stage = classify(payload);
      } catch {
        throw new RouteError("stage_rejected");
      }
      if (
        typeof row.stage !== "string" ||
        !/^[a-z][a-z0-9_-]{0,39}$/i.test(row.stage) ||
        (key && row.stage.includes(key))
      ) {
        row.stage = null;
        throw new RouteError("stage_rejected");
      }
      const details = { stage: row.stage, payload, requestId: row.request_id, signal: cancelled };
      let result;
      cancelled.throwIfAborted();
      if (live) {
        requireRoute(counters.external_model_requests < maxAttempts, "live_attempt_limit");
        // Reserve synchronously before fetch so overlapping workers and retries
        // cannot each consume the last permitted attempt.
        counters.external_model_requests++;
        row.forwarded = true;
        row.request_model = safeModel(model);
        const headers = {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": request.headers["anthropic-version"] ?? "2023-06-01",
        };
        const beta = request.headers["anthropic-beta"];
        if (typeof beta === "string") headers["anthropic-beta"] = beta;
        result = await fetchImpl(endpoint, {
          method: "POST",
          redirect: "error",
          headers,
          signal: cancelled,
          body: JSON.stringify({ ...payload, model }),
        });
      } else {
        counters.local_model_requests++;
        result = await localReply(details);
        if (typeof result === "string")
          result = new Response(result, { headers: { "content-type": "text/event-stream" } });
      }
      if (
        !result?.ok ||
        !result.body ||
        !result.headers.get("content-type")?.toLowerCase().includes("text/event-stream")
      ) {
        await result?.body?.cancel();
        throw new RouteError("model_request_failed");
      }
      const monitor = observeStream((event) => {
        if (event.type === "message_start") row.response_model = safeModel(event.message?.model);
        if (
          event.type === "message_delta" &&
          typeof event.delta?.stop_reason === "string" &&
          /^[a-z_]{1,40}$/.test(event.delta.stop_reason)
        )
          row.stop_reason = event.delta.stop_reason;
        try {
          onEvent?.({ ...details, event });
        } catch {
          throw new RouteError("event_rejected");
        }
      }, cancelled);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      await pipeline(Readable.fromWeb(result.body), monitor.stream, response, {
        signal: cancelled,
      });
      row.outcome = monitor.outcome();
    } catch (error) {
      const code =
        error instanceof RouteError
          ? error.message
          : cancelled.aborted
            ? "aborted"
            : "model_transport_failed";
      if (row) row.outcome = code;
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: code },
          }),
        );
      } else if (!response.destroyed) response.destroy();
    } finally {
      if (row) {
        row.ended_at = new Date().toISOString();
        row.elapsed_ms = performance.now() - started;
      }
      response.off("close", abort);
    }
  }
  return {
    handle,
    receipt: () => ({
      mode: live ? "live" : "local",
      ...counters,
      requests: requests.map((row) => ({ ...row })),
    }),
  };
}
