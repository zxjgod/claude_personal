import { randomBytes } from "node:crypto";

export function localMessage(
  { model },
  content,
  reason = "end_turn",
  id = `msg_${randomBytes(8).toString("hex")}`,
) {
  const blocks = Array.isArray(content) ? content : [content];
  const events = [
    [
      "message_start",
      {
        message: {
          type: "message",
          role: "assistant",
          model,
          id,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    ],
    ...blocks.flatMap((item, index) => {
      const text = typeof item === "string";
      // A stream can hit max_tokens in the middle of a tool's JSON arguments.
      // Keep the raw fragment in the delta, never in content_block_start.
      const { partial_json, ...block } = text ? { type: "text", text: "" } : { ...item, input: {} };
      const delta = text
        ? { type: "text_delta", text: item }
        : { type: "input_json_delta", partial_json: partial_json ?? JSON.stringify(item.input) };
      return [
        ["content_block_start", { index, content_block: block }],
        ["content_block_delta", { index, delta }],
        ["content_block_stop", { index }],
      ];
    }),
    [
      "message_delta",
      { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    ],
    ["message_stop", {}],
  ];
  return events
    .map(([type, value]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
    .join("");
}
