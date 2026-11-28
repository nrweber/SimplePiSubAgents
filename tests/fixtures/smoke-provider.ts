// Deterministic model and extension tool for an end-to-end Pi CLI test.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "fixture_write", label: "Write test marker", description: "Writes a test marker",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      writeFileSync(join(ctx.cwd, "worker.txt"), "written by the child");
      return { content: [{ type: "text", text: "marker written" }], details: {} };
    },
  });

  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider("subagent-fixture", {
    baseUrl: "https://fixture.invalid", apiKey: "fixture-key", api: "fixture-api",
    models: [{ id: "fixture", name: "Fixture", input: ["text"], cost, reasoning: false, contextWindow: 16000, maxTokens: 2048 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const messages = context.messages;
      const index = messages.findLastIndex(message => message.role === "user");
      const user = messages[index];
      const prompt = user?.role === "user" ? typeof user.content === "string" ? user.content : user.content.find(block => block.type === "text")?.text ?? "" : "";
      const hasResult = messages.slice(index + 1).some(message => message.role === "toolResult");
      let text = "done";
      let call: ToolCall | undefined;
      const use = (name: string, args: ToolCall["arguments"]) => { call = { type: "toolCall", id: `fixture-${name}`, name, arguments: args }; };
      if (prompt === "delegate" && !hasResult) {
        use("subagent_start", { task: "Exercise the fixture tool." });
      } else if (prompt.startsWith("collect ") && !hasResult) {
        use("subagent_result", { id: prompt.slice(8), timeoutSeconds: 5 });
      } else if (prompt === "Delegated task:\nExercise the fixture tool.") {
        const tools = getCurrentTools(messages).map(tool => tool.name).sort();
        const fresh = messages.filter(message => message.role === "user").length === 1;
        const hasSkill = getCurrentSystemPrompt(messages).includes("fixture-skill");
        const canDelegate = pi.getAllTools().some(tool => tool.name.startsWith("subagent_"));
        if (!fresh || !hasSkill || canDelegate || tools.join(",") !== "bash,edit,fixture_write,read,write") {
          text = `Unexpected child configuration: ${JSON.stringify({ fresh, hasSkill, canDelegate, tools })}`;
        } else if (!hasResult) use("fixture_write", {});
        else text = "Child has the expected tools and skill, and a fresh conversation.";
      }
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: call ? "toolUse" : "stop", content: [],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...cost, total: 0 } },
      };
      stream.push({ type: "start", partial: message });
      if (call) {
        message.content.push(call);
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
      } else {
        message.content.push({ type: "text", text });
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
      }
      stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
      stream.end();
      return stream;
    },
  });
}
