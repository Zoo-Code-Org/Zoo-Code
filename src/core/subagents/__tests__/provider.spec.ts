import { sseResponse } from "../../../test-utils/stream"
import { OpenAiHandler } from "../../../api/providers/openai"
import { SubagentManager } from "../manager"
import { runAgent } from "../runner"

it("keeps concurrent OpenAI-compatible streams isolated across tool calls", async () => {
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		const json = String(init.body)
		const name = json.includes("alpha") ? "alpha" : "beta"
		const finished = json.includes("file-" + name)
		const delta = finished
			? { content: "answer-" + name }
			: {
					tool_calls: [
						{
							index: 0,
							id: "same-id",
							type: "function",
							function: { name: "read_file", arguments: JSON.stringify({ path: name }) },
						},
					],
				}
		const event = {
			id: "test",
			object: "chat.completion.chunk",
			created: 0,
			model: "test",
			choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }],
		}
		return sseResponse("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n")
	})
	const manager = new SubagentManager()
	try {
		manager.configure(true, 2)
		const owner = { taskId: "owner" }
		const ids = ["alpha", "beta"].map((name) =>
			manager.spawn(owner, name, name, async (signal, report, id) => {
				const api = new OpenAiHandler({
					openAiApiKey: "test",
					openAiBaseUrl: "https://example.invalid/v1",
					openAiModelId: "test",
				})
				return runAgent({
					id,
					signal,
					report,
					api,
					message: name,
					rules: "",
					allowed: ["read_file"],
					reserve: vi.fn(),
					charge: vi.fn(),
					inspect: async (_, input) => {
						expect(input).toEqual({ path: name })
						return "file-" + name
					},
				})
			}),
		)
		const result = await manager.wait(owner, ids, "all", 4000)
		expect(result.agents.map((agent) => agent.output)).toEqual(["answer-alpha", "answer-beta"])
	} finally {
		manager.dispose()
		vi.unstubAllGlobals()
	}
})
