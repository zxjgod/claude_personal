import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  compactPortableSession,
  fillerPrefix,
  withLocalSpacerEndpoint,
} from "./portable-compaction.mjs";
import {
  checkLiveOutputBudget,
  configuration,
  confirmedModelMessage,
  localRecoveryAnswer,
  summaryText,
  verifyRecoveryAnswer,
  verifyRecoveryInput,
  verifySummaryInput,
} from "./portable-summary-evaluate.mjs";

const witness = {
  route: "route.txt",
  readId: "toolu_original",
  facts: ["owner-copper", "route-lamp"],
  rawOnly: ["scratch-entry", "discarded-result-details"],
  seedPrompt: "Remember owner-copper and read the route. Discard scratch-entry.",
};
const prompt = "Return the saved owner and route codes.";
const summary = "Recorded facts were owner-copper and route-lamp.";
const text = (text) => ({ type: "text", text });
const assistantUse = {
  role: "assistant",
  content: [
    { type: "tool_use", id: witness.readId, name: "Read", input: { file_path: "route.txt" } },
  ],
};
const userResult = {
  role: "user",
  content: [
    {
      type: "tool_result",
      tool_use_id: witness.readId,
      content: "route-lamp and discarded-result-details",
    },
  ],
};
const recovery = (content = [text(summary), text(prompt)]) => ({
  tools: [],
  messages: [{ role: "user", content }],
});

test("checks summary provenance when a resumed coding task exposes tools", () => {
  const payload = { ...recovery(), tools: [{ name: "Write", description: "Write a file" }] };
  const verify = (candidate) =>
    verifyRecoveryInput(candidate, witness, summary, prompt, { allowTools: true });
  assert.equal(verify(payload), summary);
  assert.throws(
    () => verifyRecoveryInput(payload, witness, summary, prompt),
    /resume_exposes_tools/,
  );
  assert.throws(
    () => verify({ ...payload, metadata: { release: witness.facts[0] } }),
    /facts_not_in_observed_summary/,
  );
  assert.throws(
    () => verify({ ...payload, system: [text(summary)] }),
    /duplicated_observed_summary/,
  );
});

test("sends paced spacer traffic to a separate loopback port with the same session and deadline", async () => {
  const modelTurns = [];
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    modelTurns.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200).end();
  });
  await new Promise((done) => model.listen(0, "127.0.0.1", done));
  try {
    const modelUrl = `http://127.0.0.1:${model.address().port}`;
    const options = {
      model: "shared-model",
      resume: "original-session",
      signal: AbortSignal.timeout(10_000),
      env: {
        LLM_BASE_URL: modelUrl,
        ANTHROPIC_BASE_URL: modelUrl,
        CCR_QUERY_DEADLINE_MS: String(Date.now() + 10000),
      },
    };
    const result = await withLocalSpacerEndpoint(options, 12, async (spacers) => {
      assert.notEqual(spacers.env.ANTHROPIC_BASE_URL, modelUrl);
      assert.equal(spacers.env.ANTHROPIC_BASE_URL, spacers.env.LLM_BASE_URL);
      assert.equal(spacers.resume, options.resume);
      assert.equal(spacers.model, options.model);
      assert.equal(spacers.signal, options.signal);
      assert.equal(spacers.env.CCR_QUERY_DEADLINE_MS, options.env.CCR_QUERY_DEADLINE_MS);
      const preconnect = await fetch(spacers.env.LLM_BASE_URL, {
        method: "HEAD",
        signal: spacers.signal,
      });
      assert.equal(preconnect.status, 204);
      const history = [assistantUse, userResult];
      for (let i = 1; i <= 12; i++) {
        const input = `${fillerPrefix}${i}`;
        const messages =
          i === 1
            ? [assistantUse, { role: "user", content: [...userResult.content, text(input)] }]
            : [...history, { role: "user", content: [text(input)] }];
        const res = await fetch(`${spacers.env.ANTHROPIC_BASE_URL}/v1/messages`, {
          method: "POST",
          body: JSON.stringify({ model: spacers.model, tools: [], messages }),
          signal: spacers.signal,
        });
        assert.equal(res.status, 200);
        assert.match(await res.text(), /Spacer acknowledged/);
      }
    });
    assert.equal(result.local_spacer_requests, 12);
    assert.deepEqual(modelTurns, []);
    assert.equal(options.env.ANTHROPIC_BASE_URL, modelUrl);
    const summaryRequest = {
      model: options.model,
      messages: [{ role: "user", content: "Summarize the conversation so far." }],
    };
    await fetch(`${options.env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: "POST",
      body: JSON.stringify(summaryRequest),
      signal: options.signal,
    });
    assert.deepEqual(modelTurns, [summaryRequest]);
  } finally {
    model.closeAllConnections();
    await new Promise((done) => model.close(done));
  }
});

test("fails the spacer phase on unknown, repeated, out-of-order or tool-bearing input", async () => {
  const first = `${fillerPrefix}1`;
  const valid = recovery([text(first)]);
  for (const [path, payload, expected] of [
    ["/unknown", valid, /Unexpected spacer endpoint/],
    ["/v1/messages", recovery([text("unrelated")]), /Unexpected spacer turn/],
    ["/v1/messages", recovery([text(`${fillerPrefix}2`)]), /Unexpected spacer turn/],
    ["/v1/messages", recovery([text(first), ...userResult.content]), /Unexpected spacer turn/],
    ["/v1/messages", recovery([...userResult.content, text(first)]), /Unexpected spacer turn/],
    ["/v1/messages", recovery([...assistantUse.content, text(first)]), /Unexpected spacer turn/],
    ["/v1/messages", { ...valid, tools: [{ name: "Write" }] }, /Unexpected tools/],
    ["/v1/messages", { ...valid, tool_choice: { type: "any" } }, /Unexpected tools/],
    ["/v1/messages/count_tokens", { ...valid, tools: [{ name: "Write" }] }, /Unexpected tools/],
  ]) {
    await assert.rejects(
      withLocalSpacerEndpoint({}, 1, async (opts) => {
        const res = await fetch(opts.env.LLM_BASE_URL + path, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400);
      }),
      expected,
    );
  }
  await assert.rejects(
    withLocalSpacerEndpoint({}, 2, async (opts) => {
      for (const expectedStatus of [200, 400]) {
        const res = await fetch(`${opts.env.LLM_BASE_URL}/v1/messages`, {
          method: "POST",
          body: JSON.stringify(valid),
        });
        assert.equal(res.status, expectedStatus);
        await res.text();
      }
    }),
    /Unexpected spacer turn/,
  );
  await assert.rejects(
    withLocalSpacerEndpoint({}, 12, async () => {}),
    /Incomplete local spacer sequence/,
  );
  const signal = AbortSignal.abort(new Error("shared deadline elapsed"));
  await assert.rejects(
    compactPortableSession({ signal }, { localSpacers: true }),
    /shared deadline elapsed/,
  );
  const controller = new AbortController();
  await assert.rejects(
    withLocalSpacerEndpoint({ signal: controller.signal }, 1, async (opts) => {
      const res = await fetch(`${opts.env.LLM_BASE_URL}/v1/messages`, {
        method: "POST",
        body: JSON.stringify(valid),
        signal: opts.signal,
      });
      assert.equal(res.status, 200);
      await res.text();
      controller.abort(new Error("deadline expired before summary"));
    }),
    /deadline expired before summary/,
  );
});

test("allows the requested live budget up to the shared limit and rejects excess or missing limits", () => {
  checkLiveOutputBudget(1024);
  checkLiveOutputBudget(4096);
  for (const invalid of [undefined, 0, -1, 0.5, "4096", 4097]) {
    assert.throws(() => checkLiveOutputBudget(invalid), /live_max_tokens_out_of_range/);
  }
});

test("accepts actual typed Read evidence and the exact observed summary alongside the neutral prompt", () => {
  verifySummaryInput(
    { messages: [{ role: "user", content: witness.seedPrompt }, assistantUse, userResult] },
    witness,
  );
  const normalized = summaryText(
    `<analysis>Reasoning</analysis>\n<summary>${summary}</summary>`,
    witness,
  );
  assert.equal(normalized, summary);
  verifyRecoveryInput(recovery(), witness, normalized, prompt);
});

test("requires the neutral focus on the actual summary request", () => {
  const { focus } = configuration(["--focus"]);
  const preceding = [
    { role: "user", content: `${witness.seedPrompt}\n${focus}` },
    assistantUse,
    userResult,
  ];
  const summaryRequest = "Summarize the conversation so far.";
  verifySummaryInput(
    { messages: [...preceding, { role: "user", content: `${summaryRequest}\n${focus}` }] },
    witness,
    focus,
  );
  for (const content of [summaryRequest, `Summarize these notes differently. ${focus}`]) {
    assert.throws(
      () =>
        verifySummaryInput({ messages: [...preceding, { role: "user", content }] }, witness, focus),
      /compaction_focus_missing_from_summary_request/,
    );
  }
  const leakedFocus = `Remember ${witness.facts[0]}.`;
  assert.throws(
    () =>
      verifySummaryInput(
        {
          messages: [...preceding, { role: "user", content: `${summaryRequest}\n${leakedFocus}` }],
        },
        witness,
        leakedFocus,
      ),
    /compaction_focus_contains_source_data/,
  );
});

test("requires exactly the owner and route codes in order with one ASCII space", () => {
  const [owner, route] = witness.facts;
  verifyRecoveryAnswer(`${owner} ${route}`, witness);
  for (const invalid of [
    `${owner}  ${route}`,
    `${owner}\t${route}`,
    `${owner}\u00a0${route}`,
    `${route} ${owner}`,
    `${owner}\n${route}`,
    ` ${owner} ${route}`,
    `${owner} ${route}\n`,
    `The codes are ${owner} ${route}`,
  ]) {
    assert.throws(() => verifyRecoveryAnswer(invalid, witness), /recovery_answer_not_exact/);
  }
});

test("recovers indistinguishable codes by the roles in the visible summary, independent of position", () => {
  const owner = "abcd".repeat(6);
  const route = "7654".repeat(6);
  const unlabelledCodes = { ...witness, facts: [owner, route] };
  const recover = (contents) => {
    const observed = summaryText(contents, unlabelledCodes);
    const visible = verifyRecoveryInput(
      recovery([text(`Earlier session:\r\n${observed.replaceAll("\n", "\r\n")}`), text(prompt)]),
      unlabelledCodes,
      observed,
      prompt,
    );
    return localRecoveryAnswer(visible);
  };
  const routeFirst = `Saved route code: ${route}.\nSaved owner code: ${owner}.`;
  assert.equal(recover(routeFirst), `${owner} ${route}`);
  assert.equal(recover(routeFirst.split("\n").reverse().join("\n")), `${owner} ${route}`);
  const swapped = recover(`Saved route code: ${owner}.\nSaved owner code: ${route}.`);
  assert.equal(swapped, `${route} ${owner}`);
  assert.throws(() => verifyRecoveryAnswer(swapped, unlabelledCodes), /recovery_answer_not_exact/);
  assert.throws(() => recover(`${owner} ${route}`), /ambiguous_local_summary_roles/);
  assert.throws(
    () => recover(`${routeFirst}\nSaved owner code: ${route}.`),
    /ambiguous_local_summary_roles/,
  );
});

test("rejects raw Read replay even when the response facts and genuine summary are also available", () => {
  const payload = recovery();
  payload.messages.unshift(assistantUse, userResult);
  assert.throws(
    () => verifyRecoveryInput(payload, witness, summary, prompt),
    /raw_history_replayed/,
  );
  const attachment = recovery([
    text(summary),
    text("File content: discarded-result-details"),
    text(prompt),
  ]);
  assert.throws(
    () => verifyRecoveryInput(attachment, witness, summary, prompt),
    /raw_history_replayed_read_scratch_text/,
  );
});

test("rejects matching facts from different text or from the new prompt", () => {
  assert.throws(
    () =>
      verifyRecoveryInput(
        recovery([text("Fabricated owner-copper and route-lamp."), text(prompt)]),
        witness,
        summary,
        prompt,
      ),
    /facts_not_in_observed_summary/,
  );
  assert.throws(
    () =>
      verifyRecoveryInput(
        recovery([text(summary), text(`${prompt} The values are owner-copper and route-lamp.`)]),
        witness,
        summary,
        prompt,
      ),
    /resume_prompt_contains_answer/,
  );
});

test("checks nested inputs, including keys, result attachments and thinking outside the summary", () => {
  const extras = [
    { type: "tool_use", id: "other", name: "Write", input: { data: [{ note: witness.facts[0] }] } },
    { type: "tool_use", id: "other", name: "Write", input: { [witness.facts[1]]: true } },
    {
      type: "tool_result",
      tool_use_id: "other",
      content: [{ type: "document", title: witness.rawOnly[0] }],
    },
    { type: "thinking", thinking: witness.facts.join(" ") },
    { type: "text", text: summary, citations: [{ cited_text: witness.facts[1] }] },
  ];
  for (const extra of extras) {
    const payload = recovery();
    payload.messages.unshift({
      role: extra.type === "tool_result" || extra.type === "text" ? "user" : "assistant",
      content: [extra],
    });
    assert.throws(
      () => verifyRecoveryInput(payload, witness, summary, prompt),
      /facts_not_in_observed_summary|raw_history_replayed/,
    );
  }
  const opaque = recovery([
    text(summary),
    { type: "document", source: { type: "base64", data: "YWJj" } },
    text(prompt),
  ]);
  assert.throws(
    () => verifyRecoveryInput(opaque, witness, summary, prompt),
    /resume_contains_opaque_source/,
  );
});

test("rejects independent witness facts beside the observed summary in the same text block", () => {
  verifyRecoveryInput(
    recovery([text(`Summary:\r\n${summary}\r\nAttached context: unrelated note.`), text(prompt)]),
    witness,
    summary,
    prompt,
  );
  const mixed = recovery([
    text(`${summary}\nAttached context: owner-copper route-lamp.`),
    text(prompt),
  ]);
  assert.throws(
    () => verifyRecoveryInput(mixed, witness, summary, prompt),
    /facts_not_in_observed_summary/,
  );
});

test("rejects removed provenance and prevents a fresh tool read on recovery", () => {
  assert.throws(
    () =>
      verifySummaryInput(
        {
          messages: [
            { role: "user", content: witness.seedPrompt },
            assistantUse,
            { role: "user", content: "route-lamp and discarded-result-details" },
          ],
        },
        witness,
      ),
    /missing_original_read_result/,
  );
  assert.throws(
    () => verifyRecoveryInput(recovery([text(prompt)]), witness, summary, prompt),
    /missing_observed_summary/,
  );
  assert.throws(
    () =>
      verifyRecoveryInput({ ...recovery(), tools: [{ name: "Read" }] }, witness, summary, prompt),
    /resume_exposes_tools/,
  );
});

test("requires the real stream to terminate and its summary to preserve both facts", () => {
  const partial = `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: summary } })}\n\n`;
  assert.throws(() => confirmedModelMessage(partial), /provider_stream_incomplete/);
  const stop = 'data: {"type":"message_stop"}\n\n';
  const start = 'data: {"type":"message_start","message":{"model":"resolved-model"}}\n\n';
  const delta = (reason) =>
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: reason } })}\n\n`;
  for (const reason of ["end_turn", "stop_sequence"]) {
    assert.deepEqual(confirmedModelMessage(`${start}${partial}${delta(reason)}${stop}`), {
      text: summary,
      model: "resolved-model",
      stopReason: reason,
    });
  }
  for (const reason of [undefined, "max_tokens", "pause_turn", "refusal", "tool_use"]) {
    assert.throws(
      () => confirmedModelMessage(`${start}${partial}${delta(reason)}${stop}`),
      /provider_text_incomplete/,
    );
  }
  assert.throws(() => summaryText("Only owner-copper", witness), /summary_missing_facts/);
  assert.throws(
    () => summaryText(`${summary} Scratch: scratch-entry`, witness),
    /summary_contains_raw_scratch/,
  );
});

test("model selection stays local unless explicit live mode pins a fixed HTTPS messages path", () => {
  assert.equal(configuration(["--model=probe-model"]).upstream, undefined);
  assert.equal(configuration(["--focus"]).upstream, undefined);
  assert.throws(() => configuration(["--focus", "--live"]), /live_requires_model/);
  assert.throws(() => configuration(["--live"]), /live_requires_model/);
  const previous = {
    url: process.env.CCR_SUMMARY_GATEWAY_URL,
    key: process.env.CCR_SUMMARY_GATEWAY_API_KEY,
  };
  try {
    process.env.CCR_SUMMARY_GATEWAY_URL = "https://example.invalid/anthropic/gateway/";
    process.env.CCR_SUMMARY_GATEWAY_API_KEY = "fixture-key";
    assert.equal(
      configuration(["--live", "--model=probe-model"]).upstream.href,
      "https://example.invalid/anthropic/gateway/v1/messages",
    );
    const focused = configuration(["--focus", "--live", "--model=probe-model"]);
    assert.equal(focused.upstream.href, "https://example.invalid/anthropic/gateway/v1/messages");
    assert.equal(focused.focus, configuration(["--focus"]).focus);
    process.env.CCR_SUMMARY_GATEWAY_URL = "https://example.invalid/anthropic?raw=unsafe";
    assert.throws(
      () => configuration(["--focus", "--live", "--model=probe-model"]),
      /live_requires_https_base_url_and_private_key/,
    );
  } finally {
    if (previous.url === undefined) delete process.env.CCR_SUMMARY_GATEWAY_URL;
    else process.env.CCR_SUMMARY_GATEWAY_URL = previous.url;
    if (previous.key === undefined) delete process.env.CCR_SUMMARY_GATEWAY_API_KEY;
    else process.env.CCR_SUMMARY_GATEWAY_API_KEY = previous.key;
  }
});
