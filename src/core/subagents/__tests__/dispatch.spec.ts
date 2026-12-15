import { randomUUID } from "node:crypto"
import { ZodError } from "zod"
import { onTestFinished } from "vitest"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ClineMessage } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import type { ApiHandler } from "../../../api"
import { asyncStreamFrom } from "../../../test-utils/stream"
import type { Task } from "../../task/Task"
import { dispatchSubagent } from "../dispatch"
import { subagents } from "../manager"

const build = vi.hoisted(() => vi.fn())
vi.mock("../../../api", () => ({ buildApiHandler: build }))
vi.mock("../../../utils/pathUtils", () => ({ isPathOutsideWorkspace: () => false }))
vi.mock("../../prompts/sections/custom-instructions", () => ({ addCustomInstructions: async () => "Project rules" }))

function setup(apiProvider: string = providerIdentifiers.openai) {
	const settings = new Map<string, unknown>([
		["experiments", { subagents: true }],
		["autoApprovalEnabled", true],
		["alwaysAllowReadOnly", true],
		["subagentMaxConcurrency", 1],
	])
	const provider = {
		contextProxy: { getGlobalState: (key: string) => settings.get(key) },
		getState: async () => ({ requestDelaySeconds: 0 }),
	}
	const createMessage = vi.fn<ApiHandler["createMessage"]>()
	const dispose = vi.fn()
	build.mockReturnValue({ createMessage, dispose, getModel: () => ({ info: { inputPrice: 1, outputPrice: 2 } }) })
	const budget = { reserveAgentRequest: vi.fn(), addAgentCost: vi.fn() }
	// The double supplies the task identity, provider, read policy, message history and approval budget.
	const task = {
		taskId: "parent",
		taskMode: "code",
		cwd: process.cwd(),
		apiConfiguration: { apiProvider },
		providerRef: { deref: () => provider },
		autoApprovalHandler: budget,
		clineMessages: [],
		combineMessages: () => [],
		rooIgnoreController: { getInstructions: () => "", validateAccess: (path: string) => !path.endsWith("private") },
	} as unknown as Task
	onTestFinished(() => subagents.release(task))
	const policy = { experiments: { subagents: true } }
	const approval: ClineMessage = { type: "ask", ask: "tool", ts: 1 }
	const start = async (callId = "start") => {
		const result = await dispatchSubagent(
			task,
			"spawn_agent",
			{ message: "Inspect the file" },
			callId,
			policy,
			approval,
		)
		if (!("id" in result)) throw new Error("Missing run ID")
		return result.id
	}
	return { task, settings, policy, provider, createMessage, dispose, budget, start, approval }
}

afterEach(() => {
	vi.clearAllMocks()
})

describe("subagent tool dispatch", () => {
	it.each([providerIdentifiers.openai, providerIdentifiers.anthropic])(
		"collects the %s result and accounts for each request",
		async (provider) => {
			const { task, policy, createMessage, dispose, budget, start, approval } = setup(provider)
			createMessage.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "usage", inputTokens: 10, outputTokens: 5 },
					{ type: "text", text: "result" },
				]),
			)
			const id = await start()
			const result = await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
			expect(result).toMatchObject({
				timedOut: false,
				agents: [{ id, state: "succeeded", output: "result", tokens: 15 }],
			})
			expect(approval.subagentResult).toMatchObject({ id, output: "result" })
			expect(budget.reserveAgentRequest).toHaveBeenCalledOnce()
			expect(budget.addAgentCost).toHaveBeenCalledWith(expect.closeTo(0.00002, 10))
			expect(dispose).toHaveBeenCalledOnce()
			expect(await dispatchSubagent(task, "get_agent_status", { ids: [] }, "list", policy)).toEqual([
				approval.subagentResult,
			])
		},
	)

	it("uses the final Anthropic cost and cumulative output once", async () => {
		const { task, createMessage, budget, start, policy } = setup(providerIdentifiers.anthropic)
		createMessage.mockReturnValueOnce(
			asyncStreamFrom([
				{ type: "usage", inputTokens: 10, outputTokens: 1 },
				{ type: "usage", inputTokens: 0, outputTokens: 6 },
				{ type: "usage", inputTokens: 0, outputTokens: 0, totalCost: 0.25 },
				{ type: "text", text: "done" },
			]),
		)
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(budget.addAgentCost).toHaveBeenCalledExactlyOnceWith(0.25)
		expect(subagents.status(task)[0].tokens).toBe(16)
	})

	it("keeps signed Anthropic thinking only in the worker tool continuation", async () => {
		const { task, createMessage, start, policy, approval } = setup(providerIdentifiers.anthropic)
		createMessage
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "reasoning", text: "display only" },
					{ type: "thinking_complete", thinking: "exact text", signature: "signed" },
					{ type: "tool_call", id: "read", name: "read_file", arguments: '{"path":"private"}' },
				]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(createMessage.mock.calls[1][1][1].content).toEqual([
			{ type: "thinking", thinking: "exact text", signature: "signed" },
			expect.objectContaining({ type: "tool_use", id: "read" }),
		])
		expect(JSON.stringify(approval)).not.toMatch(/signed|exact text|display only/)
	})

	it("passes the Gemini signature to the next request only", async () => {
		const { task, createMessage, start, policy, approval } = setup(providerIdentifiers.gemini)
		build.mockReturnValueOnce({ createMessage, getThoughtSignature: () => "signature" })
		createMessage
			.mockReturnValueOnce(
				asyncStreamFrom([
					{ type: "tool_call", id: "read", name: "read_file", arguments: '{"path":"private"}' },
				]),
			)
			.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const id = await start()
		await dispatchSubagent(task, "wait_agent", { ids: [id] }, "wait", policy)
		expect(createMessage.mock.calls[1][1][1].content).toContainEqual({
			type: "thoughtSignature",
			thoughtSignature: "signature",
		})
		expect(JSON.stringify(approval)).not.toContain("signature")
	})

	it("releases capacity when preparation never resolves", async () => {
		const { task, provider, start, createMessage, policy } = setup()
		vi.spyOn(provider, "getState").mockImplementationOnce(() => new Promise(() => {}))
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const first = await start()
		const second = await start("second")
		await dispatchSubagent(task, "stop_agent", { id: first }, "stop", policy)
		expect(
			await dispatchSubagent(task, "wait_agent", { ids: [first, second], timeout_ms: 500 }, "wait", policy),
		).toMatchObject({ agents: [{ state: "cancelled" }, { state: "succeeded" }] })
	})

	it.each(["public", "private", "revoked"])(
		"checks the ignore policy before returning %s file content",
		async (name) => {
			const { task, policy, createMessage, start, provider } = setup()
			if (name === "revoked")
				vi.spyOn(provider, "getState")
					.mockResolvedValueOnce({ requestDelaySeconds: 0 })
					.mockImplementation(async () => {
						Object.assign(task, { taskMode: "orchestrator" })
						return { requestDelaySeconds: 0 }
					})
			const directory = await realpath(await mkdtemp(join(tmpdir(), "agent-dispatch-")))
			try {
				Object.assign(task, { cwd: directory })
				await writeFile(join(directory, name), "sample content")
				createMessage
					.mockReturnValueOnce(
						asyncStreamFrom([
							{
								type: "tool_call",
								id: "read",
								name: "read_file",
								arguments: JSON.stringify({ path: name }),
							},
						]),
					)
					.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
				const id = await start()
				await dispatchSubagent(task, "wait_agent", { ids: [id], mode: "all" }, "wait", policy)
				const history = createMessage.mock.calls[1][1]
				expect(history[2].content).toMatchObject([{ type: "tool_result", is_error: name !== "public" }])
				expect(JSON.stringify(history).includes("sample content")).toBe(name === "public")
			} finally {
				await rm(directory, { recursive: true, force: true })
			}
		},
	)

	it("withholds file tools without read approval and lets the parent stop the run", async () => {
		const { task, settings, createMessage, policy, start } = setup()
		settings.set("alwaysAllowReadOnly", false)
		createMessage.mockReturnValueOnce(
			(async function* () {
				await new Promise<void>(() => {})
				yield { type: "text", text: "late" }
			})(),
		)
		const id = await start()
		await vi.waitFor(() => expect(createMessage).toHaveBeenCalledOnce())
		expect(createMessage.mock.calls[0][2]?.tools).toBeUndefined()
		await dispatchSubagent(task, "stop_agent", { id }, "stop", policy)
		expect(
			await dispatchSubagent(task, "wait_agent", { ids: [id], mode: "any", timeout_ms: 1000 }, "wait", policy),
		).toMatchObject({ timedOut: false, agents: [{ id, state: "cancelled" }] })
	})

	it.each(["abort", "abandoned"] as const)("blocks a start after the task sets %s", async (flag) => {
		const { task, start, budget } = setup()
		Object.assign(task, { [flag]: true })
		await expect(start()).rejects.toThrow("Subagents are unavailable.")
		expect(subagents.status(task)).toEqual([])
		expect(build).not.toHaveBeenCalled()
		expect(budget.reserveAgentRequest).not.toHaveBeenCalled()
	})

	it.each([
		{ field: "message", input: { message: "a".repeat(16001) } },
		{ field: "title", input: { message: "Review", title: "b".repeat(121) } },
	])("rejects an oversized $field before starting a worker", async ({ input }) => {
		const { task, policy } = setup()
		await expect(dispatchSubagent(task, "spawn_agent", input, "call", policy)).rejects.toBeInstanceOf(ZodError)
		expect(build).not.toHaveBeenCalled()
		expect(subagents.status(task)).toEqual([])
	})

	it("accepts the maximum message and title lengths", async () => {
		const { task, policy, createMessage, approval } = setup()
		createMessage.mockReturnValueOnce(asyncStreamFrom([{ type: "text", text: "done" }]))
		const input = { message: "a".repeat(16000), title: "b".repeat(120) }
		const run = await dispatchSubagent(task, "spawn_agent", input, "call", policy, approval)
		if (!("id" in run)) throw new Error("Missing run ID")
		expect(run.title).toBe(input.title)
		await expect(dispatchSubagent(task, "wait_agent", { ids: [run.id] }, "wait", policy)).resolves.toMatchObject({
			agents: [{ state: "succeeded" }],
		})
	})

	it.each(["get_agent_status", "wait_agent"] as const)("limits %s to eight run IDs", async (name) => {
		const { task, policy } = setup()
		subagents.configure(true, 2)
		const ids = Array.from({ length: 9 }, (_, i) => subagents.spawn(task, String(i), "review", async () => "done"))
		const accepted = await dispatchSubagent(task, name, { ids: ids.slice(0, 8) }, "ok", policy)
		expect("agents" in accepted ? accepted.agents : accepted).toHaveLength(8)
		await expect(dispatchSubagent(task, name, { ids }, "too-many", policy)).rejects.toBeInstanceOf(ZodError)
	})

	it.each([0, 120001])("rejects a wait timeout of %i ms before ID lookup", async (timeout_ms) => {
		const { task, policy } = setup()
		await expect(
			dispatchSubagent(task, "wait_agent", { ids: [randomUUID()], timeout_ms }, "wait", policy),
		).rejects.toBeInstanceOf(ZodError)
	})

	it.each([1, 120000])("accepts the wait boundary of %i ms", async (timeout_ms) => {
		const { task, policy } = setup()
		subagents.configure(true, 1)
		const id = subagents.spawn(task, "call", "review", async () => "done")
		await expect(
			dispatchSubagent(task, "wait_agent", { ids: [id], timeout_ms }, "wait", policy),
		).resolves.toMatchObject({ timedOut: false, agents: [{ state: "succeeded" }] })
	})

	it("rejects disabled and malformed requests before constructing a provider", async () => {
		const { task, settings, policy, start } = setup()
		await expect(dispatchSubagent(task, "wait_agent", { ids: [] }, "wait", policy)).rejects.toThrow()
		await expect(dispatchSubagent(task, "spawn_agent", { message: " " }, "invalid", policy)).rejects.toThrow()
		settings.set("experiments", { subagents: false })
		await expect(start()).rejects.toThrow("unavailable")
		expect(build).not.toHaveBeenCalled()
	})
})
