import { ElicitRequestSchema, ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { lineElicitation, tuiElicitation } from "../cli-interaction.js";

describe("MCP elicitation protocol", () => {
  it("accepts form and URL request shapes", () => {
    const form = ElicitRequestSchema.parse({
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Choose",
        requestedSchema: {
          type: "object",
          properties: { project: { type: "string", enum: ["a"] } },
        },
      },
    });
    const url = ElicitRequestSchema.parse({
      method: "elicitation/create",
      params: {
        mode: "url",
        message: "Authorize",
        url: "https://example.com/auth",
        elicitationId: "e1",
      },
    });
    expect(form.params.mode).toBe("form");
    expect(url.params.mode).toBe("url");
  });
  it("validates accept, decline, and cancel results", () => {
    for (const action of ["accept", "decline", "cancel"] as const)
      expect(ElicitResultSchema.parse({ action }).action).toBe(action);
  });
});

describe("MCP prompts across interactive clients", () => {
  const request = {
    message: "Choose",
    requestedSchema: {
      properties: {
        amount: { type: "integer", minimum: 1, maximum: 10 },
        label: { type: "string", enum: ["A", "B"] },
      },
      required: ["amount"],
    },
  };
  it("preserves required fields, enum choices and limits in Ink", async () => {
    const askElicitation = vi.fn(async () => ({ action: "cancel" as const }));
    await tuiElicitation({ askElicitation, askConfirmation: async () => false })(request);
    expect(askElicitation).toHaveBeenCalledWith("Choose", [
      { name: "amount", type: "integer", minimum: 1, maximum: 10, required: true },
      { name: "label", type: "string", enum: ["A", "B"], required: false },
    ]);
  });

  it("declines incomplete or invalid numbers and preserves EOF in the line client", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const bad of ["", "0", "1.5", "11", "NaN"])
        expect(await lineElicitation(async () => bad)(request)).toEqual({ action: "decline" });
      expect(await lineElicitation(async () => null)(request)).toEqual({ action: "cancel" });
      const input = ["2", "A"];
      expect(await lineElicitation(async () => input.shift() ?? null)(request)).toEqual({
        action: "accept",
        content: { amount: 2, label: "A" },
      });
    } finally {
      log.mockRestore();
    }
  });
});
