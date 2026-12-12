import { describe, it, expect, beforeEach, vi } from "vitest"
import { webviewMessageHandler } from "../webviewMessageHandler"
import { Task } from "../../task/Task"
import { MessageQueueService } from "../../message-queue/MessageQueueService"
import { setAbortLatch } from "../../../test-utils/run-state"
import type { ClineProvider } from "../ClineProvider"
import type { WebviewMessage } from "../../../shared/WebviewMessage"

vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
	changeLanguage: vi.fn(),
}))

vi.mock("vscode", () => {
	const mockDisposable = { dispose: vi.fn() }
	const mockEventEmitter = { event: vi.fn(), fire: vi.fn() }
	return {
		TabInputTextDiff: vi.fn(),
		CodeActionKind: { QuickFix: { value: "quickfix" } },
		window: {
			createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
			visibleTextEditors: [],
			tabGroups: { all: [], onDidChangeTabs: vi.fn(() => mockDisposable), close: vi.fn(), show: vi.fn() },
			showErrorMessage: vi.fn(),
			showWarningMessage: vi.fn(),
			showInformationMessage: vi.fn(),
			onDidChangeTextEditorSelection: vi.fn(() => mockDisposable),
		},
		workspace: {
			workspaceFolders: undefined,
			getConfiguration: vi.fn(() => ({ get: vi.fn(), update: vi.fn() })),
			fs: { stat: vi.fn().mockResolvedValue({ type: 1 }) },
			onDidSaveTextDocument: vi.fn(() => mockDisposable),
			createFileSystemWatcher: vi.fn(() => ({
				onDidCreate: vi.fn(() => mockDisposable),
				onDidDelete: vi.fn(() => mockDisposable),
				onDidChange: vi.fn(() => mockDisposable),
				dispose: vi.fn(),
			})),
		},
		ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
		Uri: {
			parse: vi.fn((str: string) => ({ toString: () => str })),
			file: vi.fn((path: string) => ({ fsPath: path })),
			joinPath: vi.fn(({ fsPath }: { fsPath: string }, ...parts: string[]) => ({
				fsPath: [fsPath, ...parts].join("/"),
			})),
		},
		env: { openExternal: vi.fn(), uriScheme: "vscode", language: "en" },
		commands: { executeCommand: vi.fn() },
		EventEmitter: vi.fn().mockImplementation(function () {
			return mockEventEmitter
		}),
		Disposable: { from: vi.fn() },
		TabInputText: vi.fn(),
		RelativePattern: class RelativePattern {
			constructor(
				public path: string,
				public pattern: string,
			) {}
		},
	}
})

const { resolveImageMentions } = vi.hoisted(() => ({
	resolveImageMentions: vi.fn(async ({ text }: { text?: string }) => ({ text: text ?? "", images: [] })),
}))
vi.mock("../../mentions/resolveImageMentions", () => ({ resolveImageMentions }))

vi.mock("../../task-persistence", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../task-persistence")>()),
	saveTaskMessages: vi.fn(),
}))

// The ask/answer boundary under review has no direct test: the webview posts
// an askResponse message, webviewMessageHandler resolves its payload, and the
// real Task.handleWebviewAskResponse gates it on the row the user answered
// (issue 998 review, human round 1). These tests cross that boundary into a
// real Task (prototype methods, seeded state) and assert the host-side
// outcome.
type RealTaskAccess = {
	clineMessages: { type: string; ask?: string; ts: number; isAnswered?: boolean; partial?: boolean; text?: string }[]
	askResponse: string | undefined
	askResponseTarget: number | undefined
	askResponseTargetRowTs: number | undefined
	awaitingAskTarget: number | undefined
	awaitingAskTargetRowTs: number | undefined
	lastMessageTs: number | undefined
	saveClineMessages: ReturnType<typeof vi.fn>
	updateClineMessage: ReturnType<typeof vi.fn>
	checkpointSave: ReturnType<typeof vi.fn>
	messageQueueService: MessageQueueService
}

function buildRealTask(): { task: Task; access: RealTaskAccess } {
	const task = Object.create(Task.prototype) as Task
	setAbortLatch(task, false)
	const access = task as unknown as RealTaskAccess
	access.clineMessages = [{ type: "ask", ask: "command", ts: 11, isAnswered: undefined, partial: undefined }]
	access.lastMessageTs = 11
	access.awaitingAskTarget = 7
	access.awaitingAskTargetRowTs = 11
	access.askResponse = undefined
	access.askResponseTarget = undefined
	access.askResponseTargetRowTs = undefined
	access.saveClineMessages = vi.fn(async () => true)
	access.updateClineMessage = vi.fn(async () => {})
	access.checkpointSave = vi.fn(async () => {})
	access.messageQueueService = new MessageQueueService()
	return { task, access }
}

describe("webviewMessageHandler askResponse into a real Task", () => {
	let provider: {
		getCurrentTask: ReturnType<typeof vi.fn>
		getState: ReturnType<typeof vi.fn>
		cwd: string
	}
	let providerAsClineProvider: ClineProvider

	beforeEach(() => {
		vi.clearAllMocks()
		provider = {
			getCurrentTask: vi.fn(),
			getState: vi.fn().mockResolvedValue({ maxImageFileSize: 5, maxTotalImageSize: 20 }),
			cwd: "/mock/workspace",
		}
		providerAsClineProvider = provider as unknown as ClineProvider
	})

	const askResponseMessage = (askTs: number | undefined, text?: string): WebviewMessage =>
		({
			type: "askResponse",
			askResponse: text === undefined ? "yesButtonClicked" : "messageResponse",
			text,
			askTs,
		}) as WebviewMessage

	it("delivers a response naming the waited row and settles it", async () => {
		const { task, access } = buildRealTask()
		provider.getCurrentTask.mockReturnValue(task)

		await webviewMessageHandler(providerAsClineProvider, askResponseMessage(11))

		// The ts the webview attached reached the host gate: the response is
		// tagged with the armed ask and the command row is stamped answered.
		expect(access.askResponse).toBe("yesButtonClicked")
		expect(access.askResponseTarget).toBe(7)
		expect(access.askResponseTargetRowTs).toBe(11)
		expect(access.clineMessages[0]!.isAnswered).toBe(true)
		expect(access.updateClineMessage).toHaveBeenCalledWith(access.clineMessages[0])
	})

	it("drops a response naming a stale row and requeues its text", async () => {
		const { task, access } = buildRealTask()
		provider.getCurrentTask.mockReturnValue(task)

		await webviewMessageHandler(providerAsClineProvider, askResponseMessage(999, "user text"))

		// The named row is not the one that waits, so the host drops the
		// response; the text re-enters the queue for the next turn.
		expect(access.askResponse).toBeUndefined()
		expect(access.clineMessages[0]!.isAnswered).toBeUndefined()
		expect(access.messageQueueService.messages.map((m) => m.text)).toEqual(["user text"])
		expect(access.updateClineMessage).not.toHaveBeenCalled()
	})
})
