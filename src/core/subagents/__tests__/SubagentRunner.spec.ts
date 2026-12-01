// npx vitest run core/subagents/__tests__/SubagentRunner.spec.ts

import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import type { SubagentDefinition } from "@roo-code/types"
import { SubagentRunner, type RunSubagentOptions } from "../SubagentRunner"
import type { SubagentSpawnRequest, SubagentTaskContext } from "../types"

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi.fn(async () => "/global-storage/run-1"),
}))

// Holds a reference to the last mock Task instance the runner built.
type MockTaskInstance = {
	run: ReturnType<typeof vi.fn>
	abortTask: ReturnType<typeof vi.fn>
	dispose: ReturnType<typeof vi.fn>
	getTokenUsage: () => { totalTokensIn: number; totalTokensOut: number }
	subagentStopRequested: boolean
	subagentPartial: boolean
	subagentSummary?: string
	subagent?: SubagentTaskContext
	context?: SubagentTaskContext
	apiConfiguration?: Record<string, unknown>
	workspacePath?: string
	maxTurns?: number
}
let lastTask: MockTaskInstance
// Set before runner.run() so the mock task's run() can reject on the first call.
let runRejectsWith: Error | undefined

vi.mock("../../task/Task", () => {
	const Task = class {
		subagent?: SubagentTaskContext
		subagentStopRequested = false
		subagentPartial = false
		subagentSummary?: string
		apiConfiguration?: Record<string, unknown>
		workspacePath?: string
		maxTurns?: number
		run = vi.fn(() => (runRejectsWith ? Promise.reject(runRejectsWith) : Promise.resolve(undefined)))
		abortTask = vi.fn(async () => undefined)
		dispose = vi.fn(async () => undefined)
		getTokenUsage = () => ({ totalTokensIn: 12, totalTokensOut: 3 })

		constructor(options: {
			subagent?: SubagentTaskContext
			apiConfiguration?: Record<string, unknown>
			workspacePath?: string
			maxTurns?: number
		}) {
			this.subagent = options.subagent
			this.apiConfiguration = options.apiConfiguration
			this.workspacePath = options.workspacePath
			this.maxTurns = options.maxTurns
			lastTask = this as unknown as MockTaskInstance
		}
	}
	return { Task }
})

vi.mock("../worktree", () => ({
	createSubagentWorktree: vi.fn(async () => "/worktrees/run-1"),
	finalizeSubagentWorktree: vi.fn(async () => ({
		path: "/worktrees/run-1",
		kept: false,
		filesChanged: 0,
	})),
}))

import { createSubagentWorktree, finalizeSubagentWorktree } from "../worktree"
import { formatSubagentOutcome } from "../formatSubagentResult"

const createWorktreeMock = vi.mocked(createSubagentWorktree)
const finalizeWorktreeMock = vi.mocked(finalizeSubagentWorktree)

const definition: SubagentDefinition = {
	name: "explore",
	description: "Explores",
	systemPrompt: "Explore.",
	source: "builtin",
	readonly: true,
}

function makeParentTask() {
	return {
		cwd: "/workspace",
		taskId: "parent-1",
		apiConfiguration: {
			apiProvider: providerIdentifiers.anthropic,
			apiKey: "test-key",
			consecutiveMistakeLimit: 3,
			toolRepetitionSoftLimit: 2,
		},
	}
}

function makeProvider() {
	return {
		context: { globalStorageUri: { fsPath: "/global-storage" } },
	}
}

function makeOptions(overrides: Partial<RunSubagentOptions> = {}): RunSubagentOptions {
	return {
		provider: makeProvider() as never,
		parentTask: makeParentTask() as never,
		definition,
		request: {
			agent: "explore",
			description: "run-1",
			prompt: "Investigate",
			isolation: "none",
		} as SubagentSpawnRequest,
		runId: "run-1",
		groupId: "group-1",
		toolUseId: "tool-1",
		maxTurns: 5,
		onProgress: vi.fn(),
		onTranscript: vi.fn(),
		log: vi.fn(),
		...overrides,
	}
}

describe("SubagentRunner", () => {
	beforeEach(() => {
		lastTask = undefined as unknown as MockTaskInstance
		runRejectsWith = undefined
		createWorktreeMock.mockReset()
		finalizeWorktreeMock.mockReset()
		createWorktreeMock.mockResolvedValue("/worktrees/run-1" as never)
		finalizeWorktreeMock.mockResolvedValue({ path: "/worktrees/run-1", kept: false, filesChanged: 0 } as never)
	})

	it("runs a subagent and returns a completed outcome", async () => {
		const onProgress = vi.fn()
		const runner = new SubagentRunner(makeOptions({ onProgress }))

		const promise = runner.run()
		expect(lastTask).toBeDefined()

		lastTask.subagentStopRequested = true
		lastTask.subagentSummary = "Found it"
		const outcome = await promise

		expect(outcome).toMatchObject({
			runId: "run-1",
			agentName: "explore",
			status: "completed",
			summary: "Found it",
			toolCallCount: 0,
			tokenUsage: { input: 12, output: 3 },
		})
		expect(lastTask.run).toHaveBeenCalledTimes(1)
	})

	it("releases the child task after a completed run", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		// The outcome must be captured before disposal clears the child's state.
		lastTask.subagentStopRequested = true
		lastTask.subagentSummary = "Found it"
		const outcome = await promise

		expect(lastTask.dispose).toHaveBeenCalledTimes(1)
		expect(outcome).toMatchObject({ status: "completed", summary: "Found it" })
	})

	it("releases the child task when the run fails", async () => {
		runRejectsWith = new Error("api down")
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		lastTask.subagentStopRequested = false
		await promise

		expect(lastTask.dispose).toHaveBeenCalledTimes(1)
	})

	it("reports a failed outcome when the task stops without completion", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		lastTask.subagentStopRequested = false
		const outcome = await promise

		expect(outcome.status).toBe("failed")
		expect(outcome.error).toContain("stopped before calling attempt_completion")
	})

	it("reports a partial failed outcome at maxTurns", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		lastTask.subagentStopRequested = false
		lastTask.subagentPartial = true
		const outcome = await promise

		expect(outcome.status).toBe("failed")
		expect(outcome.partial).toBe(true)
		expect(outcome.error).toContain("Reached maxTurns (5)")
	})

	it("marks a run cancelled when requestCancel was called before completion", async () => {
		const runner = new SubagentRunner(makeOptions({ maxTurns: 0 }))
		const promise = runner.run()

		lastTask.subagentStopRequested = false
		runner.requestCancel()
		expect(lastTask.abortTask).toHaveBeenCalledWith(true)

		// requestCancel aborts the child; the run is then cancelled.
		lastTask.run.mockResolvedValueOnce(undefined)
		const outcome = await promise
		expect(outcome.status).toBe("cancelled")
	})

	it("reports cancelled when requestCancel fires before the task is created", async () => {
		const runner = new SubagentRunner(makeOptions())
		runner.requestCancel()
		// The run has not been started, so no task exists yet and abort is
		// skipped; the run still labels its outcome cancelled.
		const outcome = await runner.run()
		expect(outcome.status).toBe("cancelled")
	})

	it("creates a worktree when isolation is worktree", async () => {
		const runner = new SubagentRunner(
			makeOptions({ request: { agent: "explore", description: "run-1", prompt: "x", isolation: "worktree" } }),
		)
		const promise = runner.run()

		expect(createWorktreeMock).toHaveBeenCalledWith({
			repoPath: "/workspace",
			worktreePath: expect.stringContaining("run-1"),
			log: expect.any(Function),
		})

		await vi.waitFor(() => expect(lastTask).toBeDefined())
		lastTask.subagentStopRequested = true

		const outcome = await promise
		expect(finalizeWorktreeMock).toHaveBeenCalledWith({
			repoPath: "/workspace",
			worktreePath: "/worktrees/run-1",
			log: expect.any(Function),
		})
		expect(outcome.worktree).toEqual({ path: "/worktrees/run-1", kept: false, filesChanged: 0 })
	})

	it("fails a writable run when its worktree cannot be created", async () => {
		createWorktreeMock.mockResolvedValueOnce(undefined as never)
		lastTask = undefined as unknown as MockTaskInstance
		const writable = { ...definition, readonly: false }
		const runner = new SubagentRunner(
			makeOptions({
				definition: writable,
				request: { agent: "general", description: "run-1", prompt: "x", isolation: "worktree" },
			}),
		)

		const outcome = await runner.run()

		// No fallback to the shared workspace: the manager holds no write lock
		// for a run that asked for a worktree.
		expect(outcome.status).toBe("failed")
		expect(outcome.error).toContain("worktree could not be created")
		expect(lastTask).toBeUndefined()
	})

	it("keeps a read-only run on the parent workspace when its worktree fails", async () => {
		createWorktreeMock.mockResolvedValueOnce(undefined as never)
		const runner = new SubagentRunner(
			makeOptions({ request: { agent: "explore", description: "run-1", prompt: "x", isolation: "worktree" } }),
		)
		const outcome = await runner.run()

		// A read-only run writes nothing, so the shared workspace is safe and the
		// run continues instead of failing on the missing worktree.
		expect(lastTask.workspacePath).toBe("/workspace")
		expect(outcome.error ?? "").not.toContain("worktree")
	})

	it("tracks read and write tool activity through the progress callback", async () => {
		const onProgress = vi.fn()
		const runner = new SubagentRunner(makeOptions({ onProgress }))
		const promise = runner.run()

		const context = lastTask.subagent
		expect(context).toBeDefined()
		context!.onToolUse?.("read_file", { file_path: "/a.ts" })
		context!.onToolUse?.("write_to_file", { file_path: "/b.ts" })

		expect(onProgress).toHaveBeenLastCalledWith(
			expect.objectContaining({
				filesRead: ["/a.ts"],
				filesModified: ["/b.ts"],
				toolCallCount: 2,
			}),
		)

		lastTask.subagentStopRequested = true
		const outcome = await promise
		expect(outcome.filesRead).toEqual(["/a.ts"])
		expect(outcome.filesModified).toEqual(["/b.ts"])
		expect(outcome.toolCallCount).toBe(2)
	})

	it("answers a followup ask with an instruction and other asks with yes", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		const context = lastTask.subagent
		const followup = context!.onAsk?.("followup" as never)
		expect(followup).toMatchObject({
			response: "messageResponse",
			text: expect.stringContaining("best assumption"),
		})

		const plan = context!.onAsk?.("planModeResponse" as never)
		expect(plan).toEqual({ response: "yesButtonClicked" })

		lastTask.subagentStopRequested = true
		await promise
	})

	it("emits transcript chunks with an incrementing sequence", async () => {
		const onTranscript = vi.fn()
		const runner = new SubagentRunner(makeOptions({ onTranscript }))
		const promise = runner.run()

		const context = lastTask.subagent
		const blocks = [{ type: "text" as const, text: "hi" }]
		context!.onTranscriptMessage?.("assistant", blocks)

		expect(onTranscript).toHaveBeenCalledWith({
			runId: "run-1",
			groupId: "group-1",
			seq: 1,
			role: "assistant",
			blocks,
		})

		lastTask.subagentStopRequested = true
		await promise
	})

	it("swallows a task run error and reports a failed outcome", async () => {
		const log = vi.fn()
		runRejectsWith = new Error("api down")
		const runner = new SubagentRunner(makeOptions({ log }))
		const promise = runner.run()

		lastTask.subagentStopRequested = false
		const outcome = await promise

		// run() logs the error instead of rejecting; the run is failed because
		// the child did not complete before stopping.
		expect(log).toHaveBeenCalledWith(expect.stringContaining("ended with an error: api down"))
		expect(outcome.status).toBe("failed")
		expect(outcome.error).toContain("stopped before calling attempt_completion")
	})

	it("falls back to a failed outcome when resolution throws before a status", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()

		// Make getTokenUsage throw during the resolution phase.
		lastTask.getTokenUsage = (() => {
			throw new Error("resolution broke")
		}) as never

		await expect(promise).resolves.toMatchObject({ status: "failed", error: "resolution broke" })
	})

	it("logs a readable formatted outcome", async () => {
		const runner = new SubagentRunner(makeOptions())
		const promise = runner.run()
		lastTask.subagentStopRequested = true
		lastTask.subagentSummary = "done"
		const outcome = await promise

		const text = formatSubagentOutcome(outcome)
		expect(text).toContain('Subagent "explore" completed.')
		expect(text).toContain("Summary:\ndone")
	})

	it("applies a model override to the child api configuration", async () => {
		const runner = new SubagentRunner(
			makeOptions({
				request: {
					agent: "explore",
					description: "run-1",
					prompt: "x",
					isolation: "none",
					model: "claude-code",
				},
			}),
		)
		const promise = runner.run()

		expect(lastTask.apiConfiguration).toMatchObject({
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-code",
		})
		expect(lastTask.workspacePath).toBe("/workspace")

		lastTask.subagentStopRequested = true
		await promise
	})

	it("writes a model override to the provider's own model field", async () => {
		const parentTask = {
			...makeParentTask(),
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "test-key",
				openRouterModelId: "old-model",
			},
		}
		const runner = new SubagentRunner(
			makeOptions({
				parentTask: parentTask as never,
				request: {
					agent: "explore",
					description: "run-1",
					prompt: "x",
					isolation: "none",
					model: "new-model",
				},
			}),
		)
		const promise = runner.run()

		expect(lastTask.apiConfiguration).toMatchObject({
			apiProvider: providerIdentifiers.openrouter,
			openRouterModelId: "new-model",
		})
		expect(lastTask.apiConfiguration).not.toHaveProperty("apiModelId")

		lastTask.subagentStopRequested = true
		await promise
	})

	it("forwards a transcript chunk to the listener without throwing", () => {
		const runner = new SubagentRunner(makeOptions())
		const message = {
			runId: "run-1",
			groupId: "group-1",
			seq: 1,
			role: "assistant" as const,
			blocks: [{ type: "text" as const, text: "hi" }],
		}

		expect(() => runner.forwardTranscript(message)).not.toThrow()
	})

	it("cleans up the worktree when the finalize step throws", async () => {
		finalizeWorktreeMock.mockRejectedValue(new Error("busy"))
		const runner = new SubagentRunner(
			makeOptions({ request: { agent: "explore", description: "run-1", prompt: "x", isolation: "worktree" } }),
		)
		const promise = runner.run()
		await vi.waitFor(() => expect(lastTask).toBeDefined())

		lastTask.subagentStopRequested = true
		const outcome = await promise

		// The happy-path finalize rejects and the catch fallback retries it
		// with a swallow guard, leaving outcome.worktree undefined.
		expect(finalizeWorktreeMock).toHaveBeenCalledTimes(2)
		expect(outcome.status).toBe("failed")
		expect(outcome.worktree).toBeUndefined()
	})

	it("describes every tool action and caps the live activity feed", async () => {
		const onProgress = vi.fn()
		const runner = new SubagentRunner(makeOptions({ onProgress }))
		const promise = runner.run()

		const context = lastTask.subagent
		expect(context).toBeDefined()

		const calls: Array<[string, Record<string, unknown>]> = [
			["search_files", { regex: "zoo", path: "/a.ts" }],
			["search_files", { path: "/a.ts" }],
			["list_files", { path: "/src" }],
			["list_files", {}],
			["codebase_search", { query: "provider", path: "/" }],
			["execute_command", { command: "pnpm test" }],
			["write_to_file", { path: "/x.ts" }],
			["edit", { path: "/edit.ts" }],
			["attempt_completion", {}],
			["unbundled_tool", {}],
		]
		for (const [tool, params] of calls) {
			context!.onToolUse?.(tool, params)
		}

		// Overflow MAX_ACTIVITY (50) so the trailing splice runs.
		for (let i = 0; i < 55; i++) {
			context!.onToolUse?.("read_file", { path: `/file-${i}.ts` })
		}

		const total = calls.length + 55
		lastTask.subagentStopRequested = true
		const outcome = await promise

		expect(outcome.toolCallCount).toBe(total)
		const lastPatch = onProgress.mock.calls.at(-1)?.[0]
		expect(lastPatch?.activity.length).toBe(50)
	})
})
