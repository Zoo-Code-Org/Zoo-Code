import { isRenderableChatMessage } from "../chat-display.js"
import type { TUIMessage } from "../../types.js"

function msg(overrides: Partial<TUIMessage>): TUIMessage {
	return { id: "1", role: "assistant", content: "", ...overrides }
}

describe("isRenderableChatMessage", () => {
	it.each([
		["keeps a streaming message even without text", msg({ partial: true }), true],
		["keeps an assistant bubble with text", msg({ content: "Done: fixed the bug." }), true],
		["drops a settled empty assistant bubble (the Roo-said ghost)", msg({}), false],
		["drops a whitespace-only settled assistant bubble", msg({ content: "  \n\t" }), false],
		[
			"drops the auto-answered completion twin placeholder",
			msg({
				role: "tool",
				content: "Task completed",
				toolName: "attempt_completion",
				toolDisplayName: "Task Complete",
				toolDisplayOutput: "✅ Task completed",
				originalType: "completion_result",
				toolData: { tool: "attempt_completion", content: "" },
			}),
			false,
		],
		[
			"keeps a completion message that carries a real result",
			msg({
				role: "tool",
				content: JSON.stringify({ tool: "attempt_completion", result: "I fixed it" }),
				toolName: "attempt_completion",
				toolDisplayName: "Task Complete",
				originalType: "completion_result",
				toolData: { tool: "attempt_completion", result: "I fixed it" },
			}),
			true,
		],
		[
			"keeps a completion message whose raw toolData content carries text",
			msg({
				role: "tool",
				content: "",
				toolName: "attempt_completion",
				originalType: "completion_result",
				toolData: { tool: "attempt_completion", content: "real output" },
			}),
			true,
		],
		[
			"keeps a streaming completion twin so live text still fills in",
			msg({
				role: "tool",
				originalType: "completion_result",
				toolName: "attempt_completion",
				toolData: { tool: "attempt_completion", content: "" },
				partial: true,
			}),
			true,
		],
		[
			"keeps non-completion tool messages even with empty content",
			msg({ role: "tool", originalType: "command_output", toolName: "execute_command" }),
			true,
		],
		["keeps user messages", msg({ role: "user", content: "hello" }), true],
		["keeps thinking messages with text", msg({ role: "thinking", content: "reading the spec" }), true],
	])("%s", (_name, message, expected) => {
		expect(isRenderableChatMessage(message)).toBe(expected)
	})
})
