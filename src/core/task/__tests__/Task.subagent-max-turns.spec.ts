// npx vitest run core/task/__tests__/Task.subagent-max-turns.spec.ts

import * as os from "os"
import * as path from "path"

import type { GlobalState, ProviderSettings, SubagentDefinition } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"
import { TelemetryService } from "@roo-code/telemetry"

import { Task } from "../Task"
import { ClineProvider } from "../../webview/ClineProvider"

const { mockSaveTaskMessages, mockSaveApiMessages } = vi.hoisted(() => ({
	mockSaveTaskMessages: vi.fn().mockResolvedValue(undefined),
	mockSaveApiMessages: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("delay", () => ({ __esModule: true, default: vi.fn().mockResolvedValue(undefined) }))
vi.mock("execa", () => ({ execa: vi.fn() }))
vi.mock("p-wait-for", () => ({ default: vi.fn().mockResolvedValue(undefined) }))

vi.mock("../../task-persistence", async (importOriginal) => {
	const mod = await importOriginal<typeof import("../../task-persistence")>()
	return {
		...mod,
		saveApiMessages: mockSaveApiMessages,
		saveTaskMessages: mockSaveTaskMessages,
		TaskHistoryStore: vi.fn().mockImplementation(function () {
			return {
				initialize: vi.fn().mockResolvedValue(undefined),
				dispose: vi.fn(),
				get: vi.fn(),
				getAll: vi.fn().mockReturnValue([]),
				upsert: vi.fn().mockResolvedValue([]),
				delete: vi.fn().mockResolvedValue(undefined),
				deleteMany: vi.fn().mockResolvedValue(undefined),
				reconcile: vi.fn().mockResolvedValue(undefined),
				initialized: Promise.resolve(),
			}
		}),
	}
})

vi.mock("../../mentions", () => ({
	parseMentions: vi
		.fn()
		.mockImplementation((text) =>
			Promise.resolve({ text: `processed: ${text}`, mode: undefined, contentBlocks: [] }),
		),
	openMention: vi.fn(),
	getLatestTerminalOutput: vi.fn(),
}))

vi.mock("../../../integrations/misc/extract-text", () => ({
	extractTextFromFile: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../environment/getEnvironmentDetails", () => ({
	getEnvironmentDetails: vi.fn().mockResolvedValue(""),
}))

vi.mock("../../ignore/RooIgnoreController")

vi.mock("../../../utils/storage", () => ({
	getTaskDirectoryPath: vi
		.fn()
		.mockImplementation((base: string, id: string) => Promise.resolve(`${base}/tasks/${id}`)),
	getSettingsDirectoryPath: vi.fn().mockImplementation((base: string) => Promise.resolve(`${base}/settings`)),
}))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn().mockReturnValue(false),
}))

vi.mock("../../../i18n", () => ({
	t: (key: string) => key,
}))

const definition: SubagentDefinition = {
	name: "explore",
	description: "Explores",
	systemPrompt: "Explore.",
	source: "builtin",
	readonly: true,
}

function makeMockProvider() {
	return {
		log: vi.fn(),
		taskHistoryStore: { get: () => undefined },
		updateTaskHistory: vi.fn().mockResolvedValue([]),
		getState: vi.fn().mockResolvedValue({}),
		getSkillsManager: vi.fn().mockReturnValue(undefined),
		postStateToWebviewWithoutTaskHistory: vi.fn().mockResolvedValue(undefined),
		flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		context: {
			globalStorageUri: { fsPath: path.join(os.tmpdir(), "test-storage-max-turns") },
			globalState: {
				get: vi.fn().mockImplementation((_key: keyof GlobalState) => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			workspaceState: {
				get: vi.fn().mockImplementation(() => undefined),
				update: vi.fn().mockResolvedValue(undefined),
				keys: vi.fn().mockReturnValue([]),
			},
			secrets: {
				get: vi.fn().mockResolvedValue(undefined),
				store: vi.fn().mockResolvedValue(undefined),
				delete: vi.fn().mockResolvedValue(undefined),
			},
			extensionUri: { fsPath: "/mock/extension" },
			extension: { packageJSON: { version: "1.0.0" } },
		},
	}
}

describe("Task subagent maxTurns", () => {
	let mockApiConfig: ProviderSettings

	beforeEach(() => {
		vi.clearAllMocks()
		mockSaveTaskMessages.mockResolvedValue(undefined)

		if (!TelemetryService.hasInstance()) {
			TelemetryService.createInstance([])
		}

		mockApiConfig = {
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-3-5-sonnet-20241022",
			apiKey: "test-api-key",
		}
	})

	function makeTask(maxTurns: number | undefined) {
		const mockProvider = makeMockProvider()

		// Double cast: plain object satisfies only the methods called by this code path.
		const task = new Task({
			provider: mockProvider as unknown as ClineProvider,
			apiConfiguration: mockApiConfig,
			task: "child task",
			startTask: false,
			parentTaskId: "parent-1",
			subagent: { runId: "child-1", groupId: "group-1", definition },
			maxTurns,
		})

		vi.spyOn(task.diffViewProvider, "reset").mockResolvedValue(undefined)
		vi.spyOn(task, "dispose").mockResolvedValue(undefined)
		vi.spyOn(task, "abortTask").mockResolvedValue(undefined)

		const requests: number[] = []
		task["attemptApiRequest"] = async function* () {
			requests.push(1)
			yield { type: "text", text: "I will read the file." } as never
		}

		return { task, requests }
	}

	it("stops at the cap when a tool turn would start another request", async () => {
		const { task, requests } = makeTask(1)

		// Step 1: one API request. Its response continues the stack (the loop asks
		// the model for a tool call), and the next pop must stop at the cap.
		const result = await task.recursivelyMakeClineRequests([{ type: "text", text: "start" }])

		expect(result).toBe(true)
		expect(task.subagentPartial).toBe(true)
		expect(requests).toHaveLength(1)
		expect(task.subagentTurnCount).toBe(1)
	})

	it("stops before the first request when the cap is already reached", async () => {
		const { task, requests } = makeTask(2)
		task.subagentTurnCount = 2

		await expect(task.recursivelyMakeClineRequests([{ type: "text", text: "start" }])).resolves.toBe(true)

		expect(task.subagentPartial).toBe(true)
		expect(requests).toHaveLength(0)
	})

	it("keeps a run without a cap unlimited", async () => {
		const { task, requests } = makeTask(0)
		task.subagentTurnCount = 1000
		task.subagentStopRequested = true

		await expect(task.recursivelyMakeClineRequests([{ type: "text", text: "start" }])).resolves.toBe(true)

		// The request ran despite the large turn count, and it completed normally.
		expect(requests).toHaveLength(1)
		expect(task.subagentPartial).toBe(false)
		expect(task.subagentTurnCount).toBe(1001)
	})

	it.each([
		["api_req_failed", "rate limited", "The subagent stopped because the API request failed: rate limited"],
		["mistake_limit_reached", undefined, "The subagent stopped after reaching its consecutive mistake limit"],
		[
			"auto_approval_max_req_reached",
			'{"count":1,"type":"requests"}',
			"The subagent stopped after reaching the auto-approval limit",
		],
	] as const)("ends the run on a terminal %s ask", async (type, text, reason) => {
		const { task } = makeTask(0)

		const answer = await task.ask(type, text)

		// Nobody can approve or retry for a child, so the ask denies and records
		// why the run must stop.
		expect(answer.response).toBe("noButtonClicked")
		expect(task.subagentTerminalError).toBe(reason)
	})

	it("stops before the next request once a terminal ask recorded its reason", async () => {
		const { task, requests } = makeTask(0)
		task.subagentTerminalError = "The subagent stopped after reaching the auto-approval limit"

		await expect(task.recursivelyMakeClineRequests([{ type: "text", text: "start" }])).resolves.toBe(true)

		expect(requests).toHaveLength(0)
	})

	it("stops when the mistake limit ask is terminal for a child", async () => {
		const { task, requests } = makeTask(0)
		task.consecutiveMistakeLimit = 1
		task.consecutiveMistakeCount = 1

		await expect(task.recursivelyMakeClineRequests([{ type: "text", text: "start" }])).resolves.toBe(true)

		// The limit ask ends the run before the request it was guarding.
		expect(requests).toHaveLength(0)
		expect(task.subagentTerminalError).toBe("The subagent stopped after reaching its consecutive mistake limit")
	})
})
