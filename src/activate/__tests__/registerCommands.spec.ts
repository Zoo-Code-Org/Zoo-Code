import type { Mock } from "vitest"
import * as vscode from "vscode"
import { TelemetryService } from "@roo-code/telemetry"

import { ContextProxy } from "../../core/config/ContextProxy"
import { ClineProvider } from "../../core/webview/ClineProvider"
import { WebviewFocusTracker } from "../../core/webview/WebviewFocusTracker"
import { makeExtensionContext } from "../../test-utils/vscode"
import { MdmService } from "../../services/mdm/MdmService"

import {
	clearSidebarPanel,
	getPanel,
	getVisibleProviderOrLog,
	openClineInNewTab,
	registerCommands,
	setPanel,
} from "../registerCommands"
import { focusPanel } from "../../utils/focusPanel"

vi.mock("execa", () => ({
	execa: vi.fn(),
}))

vi.mock("vscode", () => ({
	CodeActionKind: {
		QuickFix: { value: "quickfix" },
		RefactorRewrite: { value: "refactor.rewrite" },
	},
	Uri: {
		joinPath: vi.fn((_base: unknown, ..._pathSegments: string[]) => ({ path: _pathSegments.join("/") })),
	},
	ViewColumn: {
		Two: 2,
	},
	window: {
		createTextEditorDecorationType: vi.fn().mockReturnValue({ dispose: vi.fn() }),
		createWebviewPanel: vi.fn(),
		visibleTextEditors: [],
	},
	workspace: {
		workspaceFolders: [
			{
				uri: {
					fsPath: "/mock/workspace",
				},
			},
		],
	},
	commands: {
		registerCommand: vi.fn(),
		executeCommand: vi.fn(),
	},
}))

vi.mock("../../core/webview/ClineProvider")

vi.mock("../../shared/package", () => ({
	Package: {
		name: "zoo-code",
	},
}))

vi.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureTitleButtonClicked: vi.fn(),
		},
	},
}))

vi.mock("../../utils/focusPanel", () => ({
	focusPanel: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("../handleTask", () => ({
	handleNewTask: vi.fn(),
}))

vi.mock("../../core/config/importExport", () => ({
	importSettingsWithFeedback: vi.fn(),
}))

vi.mock("../../services/code-index/code-index-manager-registry", () => ({
	CodeIndexManagerRegistry: {
		getOrCreate: vi.fn(),
	},
}))

vi.mock("../../services/mdm/MdmService", () => ({
	MdmService: {
		getInstance: vi.fn(),
	},
}))

vi.mock("../../core/config/ContextProxy", () => ({
	ContextProxy: {
		getInstance: vi.fn(),
	},
}))

vi.mock("../../i18n", () => ({
	t: (key: string) => key,
}))

vi.mock("../../services/ripgrep/diagnostic", () => ({
	registerRipgrepDiagnosticCommand: vi.fn().mockReturnValue({ dispose: vi.fn() }),
}))

// The diagnostics service builds the report itself; what this suite has to prove is that the
// command map hands it the extension context, the output channel and the live provider list.
vi.mock("../../services/diagnostics", () => ({
	createDiagnosticsReport: vi.fn().mockResolvedValue(undefined),
}))

describe("getVisibleProviderOrLog", () => {
	let mockOutputChannel: vscode.OutputChannel

	beforeEach(() => {
		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			hide: vi.fn(),
			name: "mock",
			replace: vi.fn(),
			show: vi.fn(),
			dispose: vi.fn(),
		}
		vi.clearAllMocks()
	})

	it("returns the visible provider if found", () => {
		const mockProvider = {} as ClineProvider
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(mockProvider)

		const result = getVisibleProviderOrLog(mockOutputChannel)

		expect(result).toBe(mockProvider)
		expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
	})

	it("logs and returns undefined if no provider found", () => {
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

		const result = getVisibleProviderOrLog(mockOutputChannel)

		expect(result).toBeUndefined()
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("Cannot find any visible Roo Code instances.")
	})
})

describe("registerCommands handlers", () => {
	let mockOutputChannel: vscode.OutputChannel
	let mockContext: vscode.ExtensionContext
	let mockVisibleProvider: {
		postMessageToWebview: Mock
		retryWebviewRecovery: Mock<() => Promise<void>>
		evictCurrentTask?: Mock
		refreshWorkspace?: Mock
	}
	let mockProvider: {
		postMessageToWebview: Mock
		webviewFocusTracker: WebviewFocusTracker
		retryWebviewRecovery: Mock<() => Promise<void>>
		evictCurrentTask: Mock
		refreshWorkspace: Mock
		isViewVisible: boolean
	}
	let mockVisibleProviderInstance: ClineProvider
	let handlers: Record<string, (...args: unknown[]) => unknown>

	beforeEach(() => {
		vi.clearAllMocks()
		handlers = {}

		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			hide: vi.fn(),
			name: "mock",
			replace: vi.fn(),
			show: vi.fn(),
			dispose: vi.fn(),
		}

		mockContext = makeExtensionContext()

		mockVisibleProvider = {
			retryWebviewRecovery: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		}

		// The visible-provider double supplies message posting and explicit recovery retry. In the
		// sidebar cases it stands for a second surface - a visible tab editor - so asserting that it
		// receives no message pins the property that a click stays on the sidebar whenever the
		// sidebar's own view is visible, whatever else is on screen.
		mockVisibleProviderInstance = mockVisibleProvider as unknown as ClineProvider
		mockProvider = {
			retryWebviewRecovery: vi.fn().mockResolvedValue(undefined),
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			webviewFocusTracker: new WebviewFocusTracker(),
			evictCurrentTask: vi.fn().mockResolvedValue(undefined),
			refreshWorkspace: vi.fn().mockResolvedValue(undefined),
			webviewFocusTracker: new WebviewFocusTracker(),
			// The registered provider stands in for a visible sidebar: the view/title
			// origin of these commands always has one. The palette cases below flip this
			// flag to model a collapsed sidebar.
			isViewVisible: true,
		}
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(mockVisibleProvider)
		;(vscode.commands.registerCommand as Mock).mockImplementation(
			(id: string, cb: (...args: unknown[]) => unknown) => {
				handlers[id] = cb
				return { dispose: vi.fn() }
			},
		)

		registerCommands({
			context: mockContext,
			outputChannel: mockOutputChannel,
			provider: mockProvider as unknown as ClineProvider,
		})
	})

	it.each([false, true])("retries the appropriate provider when a visible provider exists: %s", async (visible) => {
		vi.mocked(ClineProvider.getVisibleInstance).mockReturnValue(visible ? mockVisibleProviderInstance : undefined)
		await handlers["zoo-code.retryWebviewRecovery"]()
		expect(mockVisibleProvider.retryWebviewRecovery).toHaveBeenCalledTimes(visible ? 1 : 0)
		expect(mockProvider.retryWebviewRecovery).toHaveBeenCalledTimes(visible ? 0 : 1)
	})

	afterEach(() => {
		// Reset module-level panel state to prevent leakage between tests.
		setPanel(undefined, "sidebar")
		setPanel(undefined, "tab")
	})

	it("creates the diagnostics report from all provider instances without requiring a visible provider", async () => {
		const { createDiagnosticsReport } = await import("../../services/diagnostics")
		const providers = [{}, {}]
		;(ClineProvider.getAllInstances as Mock).mockReturnValue(providers)
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

		await handlers["zoo-code.createDiagnosticsReport"]()

		// The report itself is covered by the service's own suite; nothing there can tell that this
		// registration passed the context, the channel and the instances, so the command-map call has
		// to be asserted here. A visible provider must not be required either: the report works over
		// every instance.
		expect(createDiagnosticsReport).toHaveBeenCalledWith({
			context: mockContext,
			outputChannel: mockOutputChannel,
			providers,
		})
	})

	it("registers the ripgrep diagnostic command and stores its disposable in context.subscriptions", async () => {
		const { registerRipgrepDiagnosticCommand } = await import("../../services/ripgrep/diagnostic")
		const mock = vi.mocked(registerRipgrepDiagnosticCommand)
		const disposable = mock.mock.results[0]?.value
		expect(mock).toHaveBeenCalled()
		expect(mockContext.subscriptions).toContain(disposable)
	})

	it("passes the shared focus tracker to the newTask handler", async () => {
		const { handleNewTask } = await import("../handleTask")
		const params = { prompt: "new task" }
		await handlers["zoo-code.newTask"](params)
		expect(handleNewTask).toHaveBeenCalledWith(params, mockProvider.webviewFocusTracker)
	})

	it.each(["popoutButtonClicked", "openInNewTab"])(
		"%s opens an editor chat using the registered provider's focus tracker",
		async (command) => {
			const panel: vscode.WebviewPanel = {
				viewType: "zoo-code.TabPanelProvider",
				title: "Zoo Code",
				webview: {
					options: {},
					html: "",
					cspSource: "test-webview",
					postMessage: vi.fn().mockResolvedValue(true),
					onDidReceiveMessage: vi.fn(),
					asWebviewUri: vi.fn((uri) => uri),
				},
				options: {},
				viewColumn: vscode.ViewColumn.Two,
				active: true,
				visible: true,
				onDidChangeViewState: vi.fn(),
				onDidDispose: vi.fn(),
				reveal: vi.fn(),
				dispose: vi.fn(),
			}
			vi.mocked(vscode.window.createWebviewPanel).mockReturnValue(panel)

			const result = await handlers[`zoo-code.${command}`]()

			expect(ClineProvider).toHaveBeenCalledExactlyOnceWith(
				mockContext,
				mockOutputChannel,
				"editor",
				await ContextProxy.getInstance(mockContext),
				mockProvider.webviewFocusTracker,
				undefined,
			)
			const tabProvider = vi.mocked(ClineProvider).mock.results[0].value
			expect(result).toBe(tabProvider)
			expect(tabProvider.resolveWebviewView).toHaveBeenCalledExactlyOnceWith(panel)
		},
	)

	it("creates diagnostics from all provider instances without requiring a visible provider", async () => {
		const { createDiagnosticsReport } = await import("../../services/diagnostics")
		const providers = [{}, {}]
		;(ClineProvider.getAllInstances as Mock).mockReturnValue(providers)
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

		await handlers["zoo-code.createDiagnosticsReport"]()

		expect(createDiagnosticsReport).toHaveBeenCalledWith({
			context: mockContext,
			outputChannel: mockOutputChannel,
			providers,
		})
	})

	// The sidebar title-bar handlers target the registered provider (the
	// sidebar click origin) directly, not the visible-instance heuristic.
	it("settingsButtonClicked posts both settingsButtonClicked and didBecomeVisible actions on the registered provider", () => {
		handlers["zoo-code.settingsButtonClicked"]()

		expect(TelemetryService.instance.captureTitleButtonClicked).toHaveBeenCalledWith("settings")
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "settingsButtonClicked",
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "didBecomeVisible",
		})
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledTimes(2)
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("historyButtonClicked posts historyButtonClicked action on the registered provider", () => {
		handlers["zoo-code.historyButtonClicked"]()

		expect(TelemetryService.instance.captureTitleButtonClicked).toHaveBeenCalledWith("history")
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "historyButtonClicked",
		})
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("marketplaceButtonClicked posts marketplaceButtonClicked action on the registered provider", () => {
		handlers["zoo-code.marketplaceButtonClicked"]()

		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "marketplaceButtonClicked",
		})
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	// The `commandPalette` rows sit beside the `view/title` rows in src/package.json and keep
	// these commands reachable from the palette whenever a tab panel is not the active webview
	// panel. That includes a text editor focused with the sidebar collapsed: there
	// `activeWebviewPanelId` is unset, so the `activeWebviewPanelId != zoo-code.TabPanelProvider`
	// clause passes and the handler runs against a provider whose view is not on screen.
	it("plusButtonClicked targets the visible provider when the registered sidebar provider is hidden", async () => {
		const collapsedSidebarTabProvider = {
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			evictCurrentTask: vi.fn().mockResolvedValue(undefined),
			refreshWorkspace: vi.fn().mockResolvedValue(undefined),
		}
		mockProvider.isViewVisible = false
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(collapsedSidebarTabProvider)

		await handlers["zoo-code.plusButtonClicked"]()

		// The registered provider holds a running task behind a view nobody is looking at: targeting
		// it would abort that task and post into a webview that is not visible.
		expect(mockProvider.evictCurrentTask).not.toHaveBeenCalled()
		expect(mockProvider.refreshWorkspace).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(collapsedSidebarTabProvider.evictCurrentTask).toHaveBeenCalledTimes(1)
		expect(collapsedSidebarTabProvider.postMessageToWebview).toHaveBeenNthCalledWith(1, {
			type: "action",
			action: "chatButtonClicked",
		})
		expect(collapsedSidebarTabProvider.postMessageToWebview).toHaveBeenNthCalledWith(2, {
			type: "action",
			action: "focusInput",
		})
	})

	it("plusButtonClicked leaves the registered task alone when no surface is visible", async () => {
		mockProvider.isViewVisible = false
		;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

		await handlers["zoo-code.plusButtonClicked"]()

		expect(mockProvider.evictCurrentTask).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(TelemetryService.instance.captureTitleButtonClicked).not.toHaveBeenCalledWith("plus")
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("Cannot find any visible Roo Code instances.")
	})

	it.each(["settingsButtonClicked", "historyButtonClicked", "marketplaceButtonClicked"])(
		"%s posts on the visible provider when the registered sidebar provider is hidden",
		(action) => {
			const collapsedSidebarTabProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
			mockProvider.isViewVisible = false
			;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(collapsedSidebarTabProvider)

			handlers[`zoo-code.${action}`]()

			expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
			expect(collapsedSidebarTabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action })
		},
	)

	// The same three handlers are reachable from the `commandPalette` with the sidebar collapsed
	// and no other surface on screen. `sidebarCommandTarget` then finds no target and each handler
	// must stop before its telemetry call and before posting into any webview. Only settings and
	// history record telemetry, and both record it after the guard, so the assertion is uniform
	// over the three. This is the branch the mutation advisory on this PR named
	// (`src/activate/registerCommands.ts:216`, 2 mutation test gaps with a `NoCoverage BlockStatement
	// mutant (replacement: {})` example): dropping an `if (!target) return` is observable twice
	// over here - the handler both records telemetry and dereferences `undefined` in `postActions`.
	it.each(["settingsButtonClicked", "historyButtonClicked", "marketplaceButtonClicked"])(
		"%s does nothing when the sidebar is hidden and no provider is visible",
		(action) => {
			mockProvider.isViewVisible = false
			;(ClineProvider.getVisibleInstance as Mock).mockReturnValue(undefined)

			handlers[`zoo-code.${action}`]()

			expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
			expect(TelemetryService.instance.captureTitleButtonClicked).not.toHaveBeenCalled()
			expect(mockOutputChannel.appendLine).toHaveBeenCalledWith("Cannot find any visible Roo Code instances.")
		},
	)

	// The `*InTab` handlers serve the `editor/title` menu: they target the
	// instance that owns the tracked tab panel, resolved via
	// ClineProvider.getInstanceForView.
	const tabHandlerCases: { command: string; actions: string[]; telemetry?: string }[] = [
		{
			command: "zoo-code.settingsButtonClickedInTab",
			actions: ["settingsButtonClicked", "didBecomeVisible"],
			telemetry: "settings",
		},
		{ command: "zoo-code.historyButtonClickedInTab", actions: ["historyButtonClicked"], telemetry: "history" },
		{ command: "zoo-code.marketplaceButtonClickedInTab", actions: ["marketplaceButtonClicked"] },
	]
	it.each(tabHandlerCases)(
		"$command targets the tab instance for the tracked tab panel",
		({ command, actions, telemetry }) => {
			const mockTabProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
			// Retain the tracked tab panel and pin the instance lookup
			// against its identity: a handler that resolved the sidebar view
			// or any other view must fail instead of passing on the stubbed
			// provider result alone.
			const tabPanel = {} as vscode.WebviewPanel
			setPanel(tabPanel, "tab")
			;(ClineProvider.getInstanceForView as Mock).mockReturnValue(mockTabProvider)

			handlers[command]()

			expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(tabPanel)
			for (const action of actions) {
				expect(mockTabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action })
			}
			expect(mockTabProvider.postMessageToWebview).toHaveBeenCalledTimes(actions.length)
			if (telemetry) {
				expect(TelemetryService.instance.captureTitleButtonClicked).toHaveBeenCalledWith(telemetry)
			}
			expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		},
	)

	// The `*InTab` handlers must no-op when there is no live tab instance: a
	// missing or disposed tab must not crash the handler or fall back to
	// another instance. Every handler is awaited, so an async handler that
	// slipped past its guard (rejecting on the missing instance) fails the
	// test instead of settling as an unhandled rejection.
	const inTabNoOpCommands = [
		"zoo-code.plusButtonClickedInTab",
		"zoo-code.settingsButtonClickedInTab",
		"zoo-code.historyButtonClickedInTab",
		"zoo-code.marketplaceButtonClickedInTab",
	]
	it.each(inTabNoOpCommands)("%s is a no-op when no tab panel is tracked", async (command) => {
		await handlers[command]()

		expect(ClineProvider.getInstanceForView as Mock).not.toHaveBeenCalled()
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it.each(inTabNoOpCommands)("%s is a no-op when the tab instance is disposed", async (command) => {
		const disposedPanel = {} as vscode.WebviewPanel
		setPanel(disposedPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)

		await handlers[command]()

		expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(disposedPanel)
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("acceptInput posts acceptInput message", () => {
		handlers["zoo-code.acceptInput"]()

		expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "acceptInput",
		})
	})

	it("toggleAutoApprove awaits postMessage with toggleAutoApprove action", async () => {
		// Deferred-promise pattern: pin that the handler actually awaits
		// postMessageToWebview rather than fire-and-forgetting it. If `await`
		// were dropped in the handler, handlerPromise would resolve before
		// resolvePost() is called and `settled` would flip true at the
		// microtask flush below, failing the pending-state assertion.
		let resolvePost!: () => void
		const postPromise = new Promise<void>((resolve) => {
			resolvePost = resolve
		})
		mockVisibleProvider.postMessageToWebview.mockReturnValueOnce(postPromise)

		const handlerPromise = handlers["zoo-code.toggleAutoApprove"]() as Promise<unknown>
		let settled = false
		void handlerPromise.then(() => {
			settled = true
		})
		await Promise.resolve()
		expect(settled).toBe(false)

		resolvePost()
		await handlerPromise

		expect(mockVisibleProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "toggleAutoApprove",
		})
	})

	it("focusInput awaits postMessage on the instance resolved from the tracked sidebar view", async () => {
		const fakeSidebar = {} as vscode.WebviewView
		setPanel(fakeSidebar, "sidebar")
		// The sidebar target is resolved through the live-instance lookup, so the lookup has to hand back
		// a provider that is NOT the one registered at activation: if both names refer to the same
		// double, a handler that posted to the registered provider instead of the looked-up instance
		// would pass either way.
		const sidebarProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(sidebarProvider)

		// Same deferred-promise pattern as above. focusInput first awaits
		// focusPanel() (mocked to resolve sync) and then awaits
		// provider.postMessageToWebview — so we flush two microtasks before
		// asserting the pending state, to let the handler advance past the
		// focusPanel await and suspend on the deferred postPromise.
		let resolvePost!: () => void
		const postPromise = new Promise<void>((resolve) => {
			resolvePost = resolve
		})
		sidebarProvider.postMessageToWebview.mockReturnValueOnce(postPromise)

		const handlerPromise = handlers["zoo-code.focusInput"]() as Promise<unknown>
		let settled = false
		void handlerPromise.then(() => {
			settled = true
		})
		await Promise.resolve()
		await Promise.resolve()
		expect(settled).toBe(false)

		resolvePost()
		await handlerPromise

		expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(fakeSidebar)
		expect(sidebarProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "focusInput",
		})
		// The registered provider is a different double: it must not receive the post.
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("focusInput does not post when no sidebar panel is tracked", async () => {
		await handlers["zoo-code.focusInput"]()

		// Silence is part of the contract here: with no panel tracked the command must exit
		// quietly, so a focus attempt that fails and gets logged is a failure, not a pass.
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
	})

	it("focusInput posts to the tab provider when a tab panel is tracked alongside the sidebar", async () => {
		const sidebarView = {} as vscode.WebviewView
		setPanel(sidebarView, "sidebar")
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		const tabProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(tabProvider)

		await handlers["zoo-code.focusInput"]()

		// focusPanel selects the tab when one is tracked, so the focus message follows that
		// selection: the tab webview is the one that became visible and must receive it.
		// Pin the arguments handed to focusPanel, not only the outcome: swapping them would make
		// focusPanel reveal the sidebar while the post still followed the tracked tab.
		expect(focusPanel).toHaveBeenCalledWith(tabPanel, sidebarView)
		expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(tabPanel)
		expect(tabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("focusInput posts to neither provider when the tracked tab has no live instance", async () => {
		// Negative coverage for the both-tracked lookup: focusPanel selects the tab,
		// and the focus target is resolved through getInstanceForView(tabPanel). When
		// that lookup finds no live instance (tab provider disposed or untracked), the
		// sidebar must not receive the post - focusPanel made the tab visible, so a
		// sidebar post would focus an input the user cannot see.
		const sidebarView = {} as vscode.WebviewView
		setPanel(sidebarView, "sidebar")
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		// The lookup is view-specific on purpose: the tab lookup must miss while the sidebar stays live.
		// A blanket `undefined` cannot tell "no fallback" apart from "fell back to a sidebar that also
		// resolved to nothing", which is the defect these silence assertions exist to catch.
		;(ClineProvider.getInstanceForView as Mock).mockImplementation((view: unknown) =>
			view === tabPanel ? undefined : mockProvider,
		)

		await handlers["zoo-code.focusInput"]()

		expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(tabPanel)
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
		// And silent: focusPanel selected the tab, the target lookup found no live provider,
		// and that is not an error worth a log line.
		expect(mockOutputChannel.appendLine).not.toHaveBeenCalled()
	})

	it("setPanel keeps independent refs: clearing only the tab ref re-enables the sidebar post", async () => {
		const sidebarPanel = {} as vscode.WebviewView
		setPanel(sidebarPanel, "sidebar")
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		const tabProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		;(ClineProvider.getInstanceForView as Mock).mockImplementation((view: unknown) =>
			view === tabPanel ? tabProvider : mockProvider,
		)

		// The tab ref does not wipe the sidebar ref, and while it is set the tab is the
		// focus target...
		await handlers["zoo-code.focusInput"]()
		expect(tabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()

		// ...and clearing only the tab ref re-enables the sidebar post.
		setPanel(undefined, "tab")
		await handlers["zoo-code.focusInput"]()
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
	})

	// Bidirectional independence: resolving the sidebar AFTER the tab must keep the tab
	// as the tracked surface (the reverse order is covered above).
	it("setPanel keeps the tab target when the sidebar resolves after it", async () => {
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		const tabProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(tabProvider)

		const sidebarPanel = {} as vscode.WebviewView
		setPanel(sidebarPanel, "sidebar")

		await handlers["zoo-code.focusInput"]()
		// getPanel still reports the tab and the tab keeps the focus target: the sidebar
		// resolution must not displace it.
		expect(getPanel()).toBe(tabPanel)
		expect(tabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
	})

	it("clearSidebarPanel ignores a late disposal of a replaced sidebar view", () => {
		const first = {} as vscode.WebviewView
		const second = {} as vscode.WebviewView
		setPanel(first, "sidebar")
		setPanel(second, "sidebar")

		// The replaced view's late disposal must not clear the replacement.
		clearSidebarPanel(first)
		expect(getPanel()).toBe(second)

		// The current view's disposal does clear the slot.
		clearSidebarPanel(second)
		expect(getPanel()).toBeUndefined()
	})

	it("focusInput skips a tracked sidebar whose view is no longer live", async () => {
		setPanel({} as vscode.WebviewView, "sidebar")
		// The tracked view's instance is gone: nothing may receive the input focus.
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)
		vi.mocked(focusPanel).mockClear()

		await handlers["zoo-code.focusInput"]()

		expect(mockProvider.postMessageToWebview).not.toHaveBeenCalled()
		expect(mockVisibleProvider.postMessageToWebview).not.toHaveBeenCalled()
		// The disposed view must not even be handed to focusPanel: no post is not enough.
		expect(focusPanel).toHaveBeenCalledWith(undefined, undefined)
	})

	it("focusPanel command skips a tracked sidebar whose view is no longer live", async () => {
		setPanel({} as vscode.WebviewView, "sidebar")
		// The tracked sidebar's instance is gone: the handler must not reveal it.
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)
		vi.mocked(focusPanel).mockClear()

		await handlers["zoo-code.focusPanel"]()

		expect(focusPanel).toHaveBeenCalledWith(undefined, undefined)
	})

	it("focusPanel command targets the tracked live surfaces", async () => {
		const sidebarPanel = {} as vscode.WebviewView
		setPanel(sidebarPanel, "sidebar")
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockImplementation((view: unknown) =>
			view === tabPanel || view === sidebarPanel ? {} : undefined,
		)
		vi.mocked(focusPanel).mockClear()

		await handlers["zoo-code.focusPanel"]()

		expect(focusPanel).toHaveBeenCalledWith(tabPanel, sidebarPanel)
	})

	// Coverage for the .catch arm on the sidebar title-bar post sites
	// (settingsButtonClicked posts twice, plus historyButtonClicked and
	// marketplaceButtonClicked) and acceptInput (the visible-provider path).
	// Each handler is synchronous, so the .catch arm runs on a microtask;
	// setImmediate ensures all microtasks are flushed before we assert. The
	// log messages carry a `[<handlerName>]` prefix so multi-failure logs
	// remain unambiguous; the prefix is per-handler, not per-call (both of
	// settingsButtonClicked's posts share the same prefix). Each post rejects
	// with its own error and call N is pinned to post N, so a mutant that
	// alters one catch's message cannot hide behind the other post's
	// identical log.
	it.each([
		{
			command: "zoo-code.settingsButtonClicked",
			prefix: "settingsButtonClicked",
			errorLabels: ["first post", "second post"],
			target: "sidebar" as const,
		},
		{
			command: "zoo-code.historyButtonClicked",
			prefix: "historyButtonClicked",
			errorLabels: ["post"],
			target: "sidebar" as const,
		},
		{
			command: "zoo-code.marketplaceButtonClicked",
			prefix: "marketplaceButtonClicked",
			errorLabels: ["post"],
			target: "sidebar" as const,
		},
		{ command: "zoo-code.acceptInput", prefix: "acceptInput", errorLabels: ["post"], target: "visible" as const },
	])(
		"$command logs to outputChannel when postMessageToWebview rejects",
		async ({ command, prefix, errorLabels, target }) => {
			const post =
				target === "sidebar" ? mockProvider.postMessageToWebview : mockVisibleProvider.postMessageToWebview
			post.mockReset()
			const booms = errorLabels.map((label) => new Error(label))
			booms.forEach((boom) => post.mockRejectedValueOnce(boom))

			handlers[command]()

			// Flush microtasks so the chained .catch arms run.
			await new Promise((resolve) => setImmediate(resolve))

			expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(booms.length)
			booms.forEach((boom, index) => {
				expect(mockOutputChannel.appendLine).toHaveBeenNthCalledWith(
					index + 1,
					`[${prefix}] postMessageToWebview failed: ${boom}`,
				)
			})
		},
	)

	// The two posts reject with distinct errors and the nth-call assertions
	// pin each catch's message, so neither template literal can survive
	// behind the other post's identical log.
	it("settingsButtonClickedInTab logs to outputChannel when postMessageToWebview rejects", async () => {
		const booms = [new Error("first post"), new Error("second post")]
		const mockTabProvider = {
			postMessageToWebview: vi.fn().mockRejectedValueOnce(booms[0]).mockRejectedValueOnce(booms[1]),
		}
		setPanel({} as vscode.WebviewPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(mockTabProvider)

		handlers["zoo-code.settingsButtonClickedInTab"]()

		// Flush microtasks so the chained .catch arms run.
		await new Promise((resolve) => setImmediate(resolve))

		expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(2)
		expect(mockOutputChannel.appendLine).toHaveBeenNthCalledWith(
			1,
			`[settingsButtonClickedInTab] postMessageToWebview failed: ${booms[0]}`,
		)
		expect(mockOutputChannel.appendLine).toHaveBeenNthCalledWith(
			2,
			`[settingsButtonClickedInTab] postMessageToWebview failed: ${booms[1]}`,
		)
	})

	// The history and marketplace InTab catch sites share the identical
	// single-post pattern (their sidebar equivalents are covered by the
	// it.each above); pin their exact messages too.
	it.each([
		{ command: "zoo-code.historyButtonClickedInTab", prefix: "historyButtonClickedInTab" },
		{ command: "zoo-code.marketplaceButtonClickedInTab", prefix: "marketplaceButtonClickedInTab" },
	])("$command logs to outputChannel when the tab postMessageToWebview rejects", async ({ command, prefix }) => {
		const boom = new Error("post")
		const mockTabProvider = { postMessageToWebview: vi.fn().mockRejectedValue(boom) }
		setPanel({} as vscode.WebviewPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(mockTabProvider)

		handlers[command]()

		// Flush microtasks so the chained .catch arm runs.
		await new Promise((resolve) => setImmediate(resolve))

		expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(1)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(`[${prefix}] postMessageToWebview failed: ${boom}`)
	})

	it("toggleAutoApprove logs to outputChannel when postMessageToWebview rejects", async () => {
		// toggleAutoApprove is `async` and awaits postMessageToWebview inside a
		// try/catch (rather than relying on a `.catch` microtask like the
		// void-prefixed sites), so awaiting the handler itself is sufficient to
		// observe the appendLine call.
		const boom = new Error("boom")
		mockVisibleProvider.postMessageToWebview.mockReset()
		mockVisibleProvider.postMessageToWebview.mockRejectedValue(boom)

		await handlers["zoo-code.toggleAutoApprove"]()

		expect(mockOutputChannel.appendLine).toHaveBeenCalledTimes(1)
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			`[toggleAutoApprove] postMessageToWebview failed: ${boom}`,
		)
	})

	it("plusButtonClicked calls evictCurrentTask on the registered sidebar provider", async () => {
		const evictCurrentTask = vi.fn().mockResolvedValue(undefined)
		const refreshWorkspace = vi.fn().mockResolvedValue(undefined)
		mockVisibleProvider.evictCurrentTask = evictCurrentTask
		mockVisibleProvider.refreshWorkspace = refreshWorkspace

		await handlers["zoo-code.plusButtonClicked"]()

		expect(TelemetryService.instance.captureTitleButtonClicked).toHaveBeenCalledWith("plus")
		expect(mockProvider.evictCurrentTask).toHaveBeenCalledTimes(1)
		expect(mockProvider.refreshWorkspace).toHaveBeenCalledTimes(1)
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "chatButtonClicked" })
		expect(mockProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
	})

	it("plusButtonClickedInTab evicts and posts on the tab instance for the tracked tab panel", async () => {
		const mockTabProvider = {
			postMessageToWebview: vi.fn().mockResolvedValue(undefined),
			evictCurrentTask: vi.fn().mockResolvedValue(undefined),
			refreshWorkspace: vi.fn().mockResolvedValue(undefined),
		}
		// Same identity pin as the other InTab cases: the eviction must run
		// against the provider resolved from the exact tracked tab panel.
		const tabPanel = {} as vscode.WebviewPanel
		setPanel(tabPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(mockTabProvider)

		await handlers["zoo-code.plusButtonClickedInTab"]()

		expect(ClineProvider.getInstanceForView as Mock).toHaveBeenCalledWith(tabPanel)
		expect(TelemetryService.instance.captureTitleButtonClicked).toHaveBeenCalledWith("plus")
		expect(mockTabProvider.evictCurrentTask).toHaveBeenCalledTimes(1)
		expect(mockTabProvider.refreshWorkspace).toHaveBeenCalledTimes(1)
		expect(mockTabProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "chatButtonClicked",
		})
		expect(mockTabProvider.postMessageToWebview).toHaveBeenCalledWith({ type: "action", action: "focusInput" })
	})
})

describe("openClineInNewTab", () => {
	let mockOutputChannel: vscode.OutputChannel
	let mockContext: vscode.ExtensionContext
	// Upstream's openClineInNewTab now takes a focus tracker; every call in this
	// block passes the same instance so the constructor assertions can name it.
	let tabFocusTracker: WebviewFocusTracker

	beforeEach(() => {
		vi.clearAllMocks()
		tabFocusTracker = new WebviewFocusTracker()

		mockOutputChannel = {
			appendLine: vi.fn(),
			append: vi.fn(),
			clear: vi.fn(),
			hide: vi.fn(),
			name: "mock",
			replace: vi.fn(),
			show: vi.fn(),
			dispose: vi.fn(),
		}

		mockContext = {
			subscriptions: [],
			extensionUri: { path: "/mock/ext" },
		} as unknown as vscode.ExtensionContext

		const mockPanel = {
			webview: { postMessage: vi.fn() },
			onDidChangeViewState: vi.fn(),
			onDidDispose: vi.fn(),
		}
		;(vscode.window.createWebviewPanel as Mock).mockReturnValue(mockPanel)

		// Reset module-level panel state.
		setPanel(undefined, "sidebar")
		setPanel(undefined, "tab")
	})

	it.each([false, true])(
		"clears a closed tab reference only if it is still current (replacement: %s)",
		async (replaced) => {
			await openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: new WebviewFocusTracker(),
			})
			const panel = vi.mocked(vscode.window.createWebviewPanel).mock.results[0].value
			const onDispose = vi.mocked(panel.onDidDispose).mock.calls[0][0]
			const replacement = { ...panel }
			if (replaced) setPanel(replacement, "tab")

			onDispose()

			expect(getPanel()).toBe(replaced ? replacement : undefined)
		},
	)

	it("creates a webview panel with title 'Zoo Code'", async () => {
		const webviewFocusTracker = new WebviewFocusTracker()
		await openClineInNewTab({ context: mockContext, outputChannel: mockOutputChannel, webviewFocusTracker })
		expect(ClineProvider).toHaveBeenCalledWith(
			mockContext,
			mockOutputChannel,
			"editor",
			await ContextProxy.getInstance(mockContext),
			webviewFocusTracker,
			undefined,
		)

		// No tab was tracked, so the reuse path (and its instance lookup)
		// must not run.
		expect(ClineProvider.getInstanceForView as Mock).not.toHaveBeenCalled()
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
			"zoo-code.TabPanelProvider",
			"Zoo Code",
			expect.any(Number),
			expect.objectContaining({
				enableScripts: true,
				retainContextWhenHidden: true,
			}),
		)
	})

	it("reveals the existing tab instead of creating a second panel", async () => {
		const mockExistingProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		const revealMock = vi.fn().mockResolvedValue(undefined)
		const mockPanel = {
			webview: { postMessage: vi.fn() },
			onDidChangeViewState: vi.fn(),
			onDidDispose: vi.fn(),
			reveal: revealMock,
		} as unknown as vscode.WebviewPanel
		setPanel(mockPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(mockExistingProvider)

		const result = await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		expect(result).toBe(mockExistingProvider)
		expect(revealMock).toHaveBeenCalledTimes(1)
		expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled()
		expect(mockExistingProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "didBecomeVisible",
		})
		// Each assertion above is order-blind on its own. The contract is reveal first, then the
		// didBecomeVisible post: posting first would light up an input in a panel the user cannot
		// see yet, so the invocation order is pinned directly.
		expect(revealMock.mock.invocationCallOrder[0]).toBeLessThan(
			mockExistingProvider.postMessageToWebview.mock.invocationCallOrder[0],
		)
	})

	it("creates a new tab panel when the tracked tab's provider has been disposed", async () => {
		const mockPanel = {
			webview: { postMessage: vi.fn() },
			onDidChangeViewState: vi.fn(),
			onDidDispose: vi.fn(),
			reveal: vi.fn().mockResolvedValue(undefined),
		} as unknown as vscode.WebviewPanel
		setPanel(mockPanel, "tab")
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)

		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		expect(mockPanel.reveal).not.toHaveBeenCalled()
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)
	})

	it("disposes the new panel and clears the tab ref when the first resolve rejects", async () => {
		// The tab ref is stored before the resolve and the panel's own disposal handler is registered
		// only after it, so a failed resolve used to leave a blank panel open and tracked: the next
		// click would reveal a panel whose webview never resolved.
		const failedPanel = {
			webview: { postMessage: vi.fn() },
			onDidChangeViewState: vi.fn(),
			onDidDispose: vi.fn(),
			dispose: vi.fn(),
			reveal: vi.fn().mockResolvedValue(undefined),
		} as unknown as vscode.WebviewPanel
		;(vscode.window.createWebviewPanel as Mock).mockReturnValue(failedPanel)
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)
		const ctor = ClineProvider as unknown as Mock
		// A regular function, not an arrow: the class mock is constructed with new, and an arrow factory
		// throws "is not a constructor". Once, so it is consumed by this test only.
		ctor.mockImplementationOnce(function (this: unknown) {
			return {
				resolveWebviewView: vi.fn().mockRejectedValue(new Error("webview resolve failed")),
			} as unknown as ClineProvider
		})

		await expect(
			openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: tabFocusTracker,
			}),
		).rejects.toThrow("webview resolve failed")

		expect(failedPanel.dispose).toHaveBeenCalledTimes(1)
		expect(getPanel()).toBeUndefined()
	})

	it("falls back to an undefined MdmService when MdmService.getInstance throws", async () => {
		;(MdmService.getInstance as Mock).mockImplementation(() => {
			throw new Error("MDM service not initialized")
		})

		const provider = await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		// The creation must survive the MDM lookup failure: the provider is
		// constructed with an undefined MDM service and the tab panel is
		// still created.
		const ctor = ClineProvider as unknown as Mock
		expect(ctor.mock.instances[0]).toBeDefined()
		expect(ctor).toHaveBeenCalledWith(
			mockContext,
			mockOutputChannel,
			"editor",
			undefined,
			tabFocusTracker,
			undefined,
		)
		expect(provider).toBe(ctor.mock.instances[0])
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)

		// The fallback is observable in the output channel.
		expect(mockOutputChannel.appendLine).toHaveBeenCalledWith(
			"[openClineInNewTab] MDM service unavailable, continuing without it: Error: MDM service not initialized",
		)
	})

	it("opens a new group to the right and targets ViewColumn.Two when no editors are visible", async () => {
		;(vscode.window as unknown as { visibleTextEditors: vscode.TextEditor[] }).visibleTextEditors = []

		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.newGroupRight")
		expect(vscode.commands.executeCommand).toHaveBeenCalledWith("workbench.action.lockEditorGroup")
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
			"zoo-code.TabPanelProvider",
			"Zoo Code",
			vscode.ViewColumn.Two,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [mockContext.extensionUri],
			},
		)

		// The panel icon points at the extension's asset files.
		const panel = (vscode.window.createWebviewPanel as Mock).mock.results[0].value as {
			iconPath?: { light: { path: string }; dark: { path: string } }
		}
		expect(panel.iconPath).toEqual({
			light: { path: "assets/icons/panel_light.png" },
			dark: { path: "assets/icons/panel_dark.png" },
		})
	})

	it("treats editors without a viewColumn as column 0 when computing the target column", async () => {
		// openClineInNewTab only reads viewColumn from each editor, so the
		// fixture keeps that single field.
		const editorWithoutColumn = { viewColumn: undefined } as unknown as vscode.TextEditor
		;(vscode.window as unknown as { visibleTextEditors: vscode.TextEditor[] }).visibleTextEditors = [
			editorWithoutColumn,
		]

		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		// lastCol falls back to 0, so the panel lands on column 1 instead of
		// opening a new editor group.
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.newGroupRight")
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
			"zoo-code.TabPanelProvider",
			"Zoo Code",
			1,
			expect.objectContaining({ enableScripts: true }),
		)
	})

	it("places the tab panel one column right of the rightmost visible editor", async () => {
		// openClineInNewTab only reads viewColumn from each editor, so the
		// fixtures keep that single field.
		;(vscode.window as unknown as { visibleTextEditors: vscode.TextEditor[] }).visibleTextEditors = [
			{ viewColumn: 1 } as unknown as vscode.TextEditor,
			{ viewColumn: 3 } as unknown as vscode.TextEditor,
		]

		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		// lastCol is 3, so the panel lands on column 4 without opening a new
		// editor group.
		expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith("workbench.action.newGroupRight")
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
			"zoo-code.TabPanelProvider",
			"Zoo Code",
			4,
			expect.objectContaining({ enableScripts: true }),
		)
	})

	it("constructs the tab provider with the 'editor' context and the live MdmService instance", async () => {
		const mockMdm = { name: "mock-mdm" }
		// MdmService has a private constructor, so pin a sentinel stand-in.
		;(MdmService.getInstance as Mock).mockReturnValue(mockMdm as unknown as MdmService)

		const provider = await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		const ctor = ClineProvider as unknown as Mock
		expect(ctor).toHaveBeenCalledTimes(1)
		expect(ctor).toHaveBeenCalledWith(mockContext, mockOutputChannel, "editor", undefined, tabFocusTracker, mockMdm)
		expect(provider).toBe(ctor.mock.instances[0])
	})

	it("posts didBecomeVisible only for visible state changes and clears the tracked tab on dispose", async () => {
		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		// Retain the panel returned during creation and pin the tracked tab
		// against it with identity (not a weak defined check), so a wrong or
		// duplicated tracked panel fails before the dispose assertions.
		const panel = (vscode.window.createWebviewPanel as Mock).mock.results[0].value as {
			onDidChangeViewState: Mock
			onDidDispose: Mock
		}
		expect(getPanel()).toBe(panel)

		const stateHandler = panel.onDidChangeViewState.mock.calls[0][0] as (event: {
			webviewPanel: { visible: boolean; webview: { postMessage: (message: unknown) => void } }
		}) => void
		const visibleEvent = { webviewPanel: { visible: true, webview: { postMessage: vi.fn() } } }
		stateHandler(visibleEvent)
		expect(visibleEvent.webviewPanel.webview.postMessage).toHaveBeenCalledWith({
			type: "action",
			action: "didBecomeVisible",
		})

		const hiddenEvent = { webviewPanel: { visible: false, webview: { postMessage: vi.fn() } } }
		stateHandler(hiddenEvent)
		expect(hiddenEvent.webviewPanel.webview.postMessage).not.toHaveBeenCalled()

		const disposeHandler = panel.onDidDispose.mock.calls[0][0] as () => void
		disposeHandler()
		expect(getPanel()).toBeUndefined()
	})

	it("serializes concurrent opens so overlapping calls create one panel and share one provider", async () => {
		const [first, second] = await Promise.all([
			openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: tabFocusTracker,
			}),
			openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: tabFocusTracker,
			}),
		])

		// Overlapping "Open in editor" calls must share the in-flight
		// creation: exactly one tab panel is created and both callers receive
		// the same constructed provider. Pinning both results against the
		// mocked constructor (not just against each other) keeps the test
		// failing if the shared result is undefined.
		const ctor = ClineProvider as unknown as Mock
		const constructed = ctor.mock.instances[0]
		expect(constructed).toBeDefined()
		expect(first).toBe(constructed)
		expect(second).toBe(constructed)
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)
	})

	it("shares one in-flight creation when openInNewTab and popoutButtonClicked start before it resolves", async () => {
		// Defer the first creation at ContextProxy.getInstance so both command
		// handlers can start while the creation is still in flight.
		let resolveContextProxy!: () => void
		;(ContextProxy.getInstance as Mock).mockReturnValue(
			new Promise<void>((resolve) => {
				resolveContextProxy = resolve
			}),
		)

		const commandHandlers: Record<string, (...args: unknown[]) => unknown> = {}
		;(vscode.commands.registerCommand as Mock).mockImplementation(
			(id: string, cb: (...args: unknown[]) => unknown) => {
				commandHandlers[id] = cb
				return { dispose: vi.fn() }
			},
		)
		const sidebarProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		registerCommands({
			context: mockContext,
			outputChannel: mockOutputChannel,
			provider: sidebarProvider as unknown as ClineProvider,
		})

		const started = [commandHandlers["zoo-code.openInNewTab"](), commandHandlers["zoo-code.popoutButtonClicked"]()]

		// While the shared creation is suspended at ContextProxy.getInstance,
		// neither caller has created a panel yet.
		expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled()

		resolveContextProxy()
		const [first, second] = await Promise.all(started)

		// Both command entry points await the shared in-flight creation:
		// exactly one tab panel is created and both results are the same
		// constructed provider.
		const ctor = ClineProvider as unknown as Mock
		const constructed = ctor.mock.instances[0]
		expect(constructed).toBeDefined()
		expect(first).toBe(constructed)
		expect(second).toBe(constructed)
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)
	})

	it("creates a fresh panel for a new call once the previous creation settled and its provider disposed", async () => {
		// The first open settles and tracks its panel.
		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)

		// The tracked provider is disposed, so the next open cannot reuse the
		// existing tab: the settled (and cleared) in-flight promise must not
		// be returned, and a fresh panel is created.
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)

		const secondProvider = await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		const ctor = ClineProvider as unknown as Mock
		const second = ctor.mock.instances[1]
		expect(second).toBeDefined()
		expect(secondProvider).toBe(second)
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2)
	})

	it("does not reuse a rejected creation: a later call creates a fresh panel", async () => {
		// Creation fails partway through. The in-flight slot has to be cleared even on
		// rejection, otherwise every later "Open in editor" receives this same rejected
		// promise and the command is permanently broken for the session.
		const failure = new Error("ContextProxy unavailable")
		;(ContextProxy.getInstance as Mock).mockRejectedValueOnce(failure)

		await expect(
			openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: tabFocusTracker,
			}),
		).rejects.toThrow("ContextProxy unavailable")

		const provider = await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})

		const ctor = ClineProvider as unknown as Mock
		expect(ctor.mock.instances[0]).toBeDefined()
		expect(provider).toBe(ctor.mock.instances[0])
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(1)
	})

	it("hands the same rejection to every caller sharing a failed creation", async () => {
		const failure = new Error("ContextProxy unavailable")
		// Once only: the two callers share one creation, and a persistent rejection would
		// leak into the next test.
		;(ContextProxy.getInstance as Mock).mockRejectedValueOnce(failure)

		const open = () =>
			openClineInNewTab({
				context: mockContext,
				outputChannel: mockOutputChannel,
				webviewFocusTracker: tabFocusTracker,
			})

		const results = await Promise.allSettled([open(), open()])

		// Overlapping callers share one creation, so both observe the original rejection
		// rather than one of them silently receiving a later, unrelated result.
		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"])
		expect((results[0] as PromiseRejectedResult).reason).toBe(failure)
		expect((results[1] as PromiseRejectedResult).reason).toBe(failure)
		expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled()
	})

	it("keeps the replacement panel tracked when a stale panel's disposal fires late", async () => {
		// Capture each created panel so the first panel's (stale) dispose
		// handler can fire after the replacement is already tracked.
		const createdPanels: { onDidDispose: Mock }[] = []
		;(vscode.window.createWebviewPanel as Mock).mockImplementation(() => {
			const panel = {
				webview: { postMessage: vi.fn() },
				onDidChangeViewState: vi.fn(),
				onDidDispose: vi.fn(),
			}
			createdPanels.push(panel)
			return panel
		})

		// First open creates and tracks panel A.
		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})
		expect(getPanel()).toBe(createdPanels[0])

		// Panel A's provider is disposed before the second open, so the
		// second open creates the replacement panel B.
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(undefined)
		await openClineInNewTab({
			context: mockContext,
			outputChannel: mockOutputChannel,
			webviewFocusTracker: tabFocusTracker,
		})
		expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2)
		expect(getPanel()).toBe(createdPanels[1])

		// Panel A's stale dispose handler fires after the replacement is
		// tracked; it must not clobber the replacement's ref.
		createdPanels[0].onDidDispose.mock.calls[0][0]()

		expect(getPanel()).toBe(createdPanels[1])

		// Tab-surface commands still reach the provider that owns the
		// replacement panel after the stale disposal.
		const replacementProvider = { postMessageToWebview: vi.fn().mockResolvedValue(undefined) }
		;(ClineProvider.getInstanceForView as Mock).mockReturnValue(replacementProvider)
		const commandHandlers: Record<string, (...args: unknown[]) => unknown> = {}
		;(vscode.commands.registerCommand as Mock).mockImplementation(
			(id: string, cb: (...args: unknown[]) => unknown) => {
				commandHandlers[id] = cb
				return { dispose: vi.fn() }
			},
		)
		registerCommands({
			context: mockContext,
			outputChannel: mockOutputChannel,
			provider: {} as ClineProvider,
		})
		await commandHandlers["zoo-code.historyButtonClickedInTab"]()
		expect(replacementProvider.postMessageToWebview).toHaveBeenCalledWith({
			type: "action",
			action: "historyButtonClicked",
		})
	})
})
