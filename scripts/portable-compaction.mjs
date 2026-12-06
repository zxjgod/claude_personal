import assert from "node:assert/strict";
import { createServer } from "node:http";
import { localMessage } from "./fixtures/anthropic-message.mjs";

export const fillerPrefix = "LOCAL_COMPACTION_SPACER_";

// Only the intermediate CLI receives this endpoint. It has no upstream or forwarding path.
export async function withLocalSpacerEndpoint(options, count, run) {
  let accepted = 0;
  let failure;
  const server = createServer(async (request, response) => {
    try {
      const path = request.url?.split("?", 1)[0];
      // The native CLI checks its configured base URL before its first messages request.
      if (
        request.method === "HEAD" &&
        request.url === "/" &&
        !request.headers["transfer-encoding"] &&
        Number(request.headers["content-length"] ?? 0) === 0
      ) {
        response.writeHead(204).end();
        return;
      }
      assert(
        request.method === "POST" &&
          (path === "/v1/messages" || path === "/v1/messages/count_tokens"),
        "Unexpected spacer endpoint",
      );
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new Error("Invalid spacer request JSON");
      }
      assert(
        (payload.tools === undefined || (Array.isArray(payload.tools) && !payload.tools.length)) &&
          (!payload.tool_choice || ["none", "auto"].includes(payload.tool_choice.type)),
        "Unexpected tools on the spacer endpoint",
      );
      const last = payload.messages?.at(-1);
      const content =
        typeof last?.content === "string" ? [{ type: "text", text: last.content }] : last?.content;
      // An interrupt immediately after a tool result can put that old result and the
      // first new user input in a single Anthropic user message.
      const previous = payload.messages?.at(-2);
      const returnedIds = new Set(
        accepted === 0 && previous?.role === "assistant" && Array.isArray(previous.content)
          ? previous.content.filter((block) => block.type === "tool_use").map((block) => block.id)
          : [],
      );
      const input = Array.isArray(content) ? content.at(-1) : undefined;
      assert(
        last?.role === "user" &&
          Array.isArray(content) &&
          content
            .slice(0, -1)
            .every(
              (b) =>
                b.type === "tool_result" &&
                typeof b.tool_use_id === "string" &&
                returnedIds.delete(b.tool_use_id),
            ) &&
          input?.type === "text" &&
          input.text === `${fillerPrefix}${accepted + 1}` &&
          accepted < count,
        "Unexpected spacer turn or content",
      );
      if (path.endsWith("/count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
        return;
      }
      accepted++;
      response
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(localMessage(payload, "Spacer acknowledged."));
    } catch (error) {
      failure ??= error;
      response.writeHead(400, { "content-type": "application/json" }).end(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "Invalid local spacer request" },
        }),
      );
    }
  });
  options.signal?.throwIfAborted();
  await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const result = await run({
      ...options,
      env: {
        ...options.env,
        LLM_PROVIDER: "anthropic",
        LLM_BASE_URL: url,
        ANTHROPIC_BASE_URL: url,
        LLM_API_KEY: "local-spacer",
        ANTHROPIC_API_KEY: "local-spacer",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CODE_USE_BEDROCK: "0",
        CLAUDE_CODE_USE_VERTEX: "0",
        CLAUDE_CODE_USE_FOUNDRY: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    });
    if (failure) throw failure;
    options.signal?.throwIfAborted();
    assert.equal(accepted, count, "Incomplete local spacer sequence");
    return { ...result, local_spacer_requests: accepted };
  } catch (error) {
    throw failure ?? error;
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

async function headless(prompt, options, onProcess) {
  options.signal?.throwIfAborted();
  const { query } = await import("../dist/sdk.js");
  let spawned;
  let closed;
  let boundary;
  let results = 0;
  let acknowledge;
  async function* pacedTurns() {
    for await (const input of prompt) {
      const completed = new Promise((resolve) => {
        acknowledge = resolve;
      });
      yield input;
      await completed;
    }
  }
  const messages = query({
    // Claude Code can coalesce concurrently queued turns. Complete each spacer first.
    prompt: typeof prompt === "string" ? prompt : pacedTurns(),
    options: {
      ...options,
      tools: [],
      canUseTool: undefined,
      onDiagnostic: (event) => {
        if (event.type === "process_spawned") {
          spawned = event;
          onProcess?.(event);
        }
        if (event.type === "process_closed") {
          closed = event;
          acknowledge?.();
          onProcess?.(event);
        }
      },
    },
  });
  for await (const message of messages) {
    if (message.type === "result") {
      options.signal?.throwIfAborted();
      assert.equal(message.session_id, options.resume);
      assert.equal(message.is_error, false, JSON.stringify(message.errors));
      assert.notEqual(
        message.session_save_failed,
        true,
        "Intermediate CLI could not save the session",
      );
      results++;
      acknowledge?.();
    }
    if (message.type === "system" && message.subtype === "compact_boundary") {
      assert.equal(message.session_id, options.resume);
      boundary = message.compact_metadata;
    }
    assert.notEqual(message.subtype, "abnormal_exit", message.message);
  }
  options.signal?.throwIfAborted();
  assert.equal(closed?.exit_code, 0, "The intermediate CLI must have exited cleanly");
  return {
    process_pid: closed.pid,
    process_spawned_pid: spawned?.pid,
    process_spawned_at: spawned?.at,
    process_closed_at: closed.at,
    results,
    boundary,
  };
}

export async function compactPortableSession(
  options,
  { spacerCount = 12, focus, localSpacers = false, onProcess, runPhase = headless } = {},
) {
  async function* spacerTurns() {
    // CCR retains a tail of 20 messages. These are ordinary turns in the saved session.
    for (let i = 1; i <= spacerCount; i++) yield `${fillerPrefix}${i}`;
  }
  const runSpacers = (spacerOptions) =>
    runPhase(spacerTurns(), spacerOptions, (event) => onProcess?.("spacers", event));
  const spacers = localSpacers
    ? await withLocalSpacerEndpoint(options, spacerCount, runSpacers)
    : await runSpacers(options);
  assert.equal(spacers.results, spacerCount, "Every spacer turn must complete");
  const result = await runPhase(focus ? `/compact ${focus}` : "/compact", options, (event) =>
    onProcess?.("summary", event),
  );
  assert.equal(result.results, 1);
  assert.equal(
    result.boundary?.trigger,
    "manual",
    "Expected a manual compaction boundary from the CLI",
  );
  assert.notEqual(result.boundary.persisted, false, "Manual compaction was not saved");
  return {
    ...result,
    ...(localSpacers && { local_spacer_requests: spacers.local_spacer_requests }),
    spacer_process_pid: spacers.process_pid,
    spacer_process_spawned_pid: spacers.process_spawned_pid,
    spacer_process_spawned_at: spacers.process_spawned_at,
    spacer_process_closed_at: spacers.process_closed_at,
    session_id: options.resume,
  };
}
