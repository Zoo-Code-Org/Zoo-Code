import { mkdir, mkdtemp, realpath, rm } from "fs/promises"
import os from "os"
import path from "path"
import { workspace } from "vscode"

import { listFiles } from "../../../services/glob/list-files"
import { regexSearchFiles } from "../../../services/ripgrep"
import { makeUri } from "../../../test-utils/vscode"
import type { Task } from "../../task/Task"
import { DispatchState } from "../../task/dispatchState"
import type { RequestPolicySnapshot } from "../../prompts/tools/effective-tool-policy"
import type { RooIgnoreController } from "../../ignore/RooIgnoreController"
import { presentAssistantMessage } from "../presentAssistantMessage"

vi.mock("../../task/Task")
vi.mock("../../../services/glob/list-files", () => ({ listFiles: vi.fn() }))
vi.mock("../../../services/ripgrep", () => ({ regexSearchFiles: vi.fn() }))
vi.mock("../../tools/validateToolUse", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../tools/validateToolUse")>()
	return { ...actual, validateToolUse: vi.fn() }
})
vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureToolUsage: vi.fn(),
			captureConsecutiveMistakeError: vi.fn(),
			captureException: vi.fn(),
			captureEvent: vi.fn(),
		},
	},
}))

const snapshot: RequestPolicySnapshot = { disabledTools: [], customModes: [] }
const originalFolders = workspace.workspaceFolders

describe("read tool consent through the assistant presenter", () => {
	let temp: string
	let cwd: string

	function makeTask(
		name: "list_files" | "search_files",
		ask: Task["ask"],
		say: Task["say"] = vi.fn<Task["say"]>().mockResolvedValue(undefined),
	): Task {
		const controller = {
			waitForInitialLoad: vi.fn().mockResolvedValue(undefined),
			validateAccess: vi.fn(() => true),
		} as unknown as RooIgnoreController
		const block = {
			type: "tool_use" as const,
			id: "read-call",
			name,
			params: { path: "src", regex: "needle" },
			nativeArgs: name === "list_files" ? { path: "src", recursive: false } : { path: "src", regex: "needle" },
			partial: false,
		}
		// The double supplies the presenter state and read-tool methods used by this boundary.
		return {
			taskId: "read-task",
			instanceId: "read-instance",
			abort: false,
			dispatchState: DispatchState.IDLE,
			pendingWork: null,
			currentStreamingContentIndex: 0,
			assistantMessageContent: [block],
			userMessageContent: [],
			didCompleteReadingStream: true,
			didRejectTool: false,
			didAlreadyUseTool: false,
			activeToolContexts: new Map(),
			consecutiveMistakeCount: 0,
			clineMessages: [],
			cwd,
			rooIgnoreController: controller,
			api: { getModel: () => ({ id: "test-model", info: {} }) },
			apiConfiguration: { apiProvider: "test" },
			getTaskMode: vi.fn().mockResolvedValue("code"),
			recordToolUsage: vi.fn(),
			recordToolError: vi.fn(),
			toolRepetitionDetector: { check: vi.fn().mockReturnValue({ action: "allow" }) },
			providerRef: { deref: () => ({ getState: async () => ({ mode: "code", customModes: [] }) }) },
			ask,
			say,
			pushToolResultToUserContent: vi.fn(),
		} as unknown as Task
	}

	beforeEach(async () => {
		vi.clearAllMocks()
		temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "zoo-read-presenter-")))
		cwd = path.join(temp, "workspace")
		await mkdir(path.join(cwd, "src"), { recursive: true })
		Object.defineProperty(workspace, "workspaceFolders", {
			configurable: true,
			value: [{ uri: makeUri(cwd), name: "workspace", index: 0 }],
		})
	})

	afterEach(async () => {
		Object.defineProperty(workspace, "workspaceFolders", { configurable: true, value: originalFolders })
		await rm(temp, { recursive: true, force: true })
	})

	it.each(["list_files", "search_files"] as const)("runs %s only after the real approval callback", async (name) => {
		const events: string[] = []
		let answer: (response: { response: "yesButtonClicked" | "noButtonClicked" }) => void = () => {}
		const ask = vi.fn<Task["ask"]>(() => {
			events.push("ask")
			return new Promise((resolve) => (answer = resolve))
		})
		const say = vi.fn<Task["say"]>().mockImplementation(async (type) => {
			if (type === "tool") events.push("say")
		})
		vi.mocked(listFiles).mockImplementation(async () => {
			events.push("scan")
			return [[path.join(cwd, "src", "one.ts")], false]
		})
		vi.mocked(regexSearchFiles).mockImplementation(async () => {
			events.push("scan")
			return "search result"
		})
		const task = makeTask(name, ask, say)

		const pending = presentAssistantMessage(task, snapshot)
		await vi.waitFor(() => expect(ask).toHaveBeenCalledOnce())
		const request = JSON.parse(ask.mock.calls[0][1] ?? "{}")
		expect(request.content).toBeUndefined()
		expect(events).toEqual(["ask"])
		answer({ response: "yesButtonClicked" })
		await pending
		expect(events).toEqual(["ask", "scan", "say"])
		expect(say).toHaveBeenCalledWith("tool", expect.stringContaining('"content":'))
	})

	it.each(["list_files", "search_files"] as const)("does not scan %s after a denied approval", async (name) => {
		const scan = name === "list_files" ? vi.mocked(listFiles) : vi.mocked(regexSearchFiles)
		const ask = vi.fn<Task["ask"]>().mockResolvedValue({ response: "noButtonClicked" })
		const say = vi.fn<Task["say"]>().mockResolvedValue(undefined)
		const task = makeTask(name, ask, say)
		await presentAssistantMessage(task, snapshot)
		expect(ask).toHaveBeenCalledOnce()
		expect(scan).not.toHaveBeenCalled()
		expect(say).not.toHaveBeenCalledWith("tool", expect.anything())
	})
})
