import { randomBytes } from "node:crypto";

export function localMessage(
  { model },
  content,
  reason = "end_turn",
  id = `msg_${randomBytes(8).toString("hex")}`,
) {
  const block =
    typeof content === "string" ? { type: "text", text: "" } : { ...content, input: {} };
  const delta =
    typeof content === "string"
      ? { type: "text_delta", text: content }
      : { type: "input_json_delta", partial_json: JSON.stringify(content.input) };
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
    ["content_block_start", { index: 0, content_block: block }],
    ["content_block_delta", { index: 0, delta }],
    ["content_block_stop", { index: 0 }],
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
