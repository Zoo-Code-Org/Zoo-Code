import * as vscode from "vscode"
import delay from "delay"

import type { CommandId, ExtensionMessage } from "@roo-code/types"
import { TelemetryService } from "@roo-code/telemetry"

import { getCommand } from "../utils/commands"
import { ClineProvider } from "../core/webview/ClineProvider"
import type { WebviewFocusTracker } from "../core/webview/WebviewFocusTracker"
import { ContextProxy } from "../core/config/ContextProxy"
import { focusPanel } from "../utils/focusPanel"
import { handleNewTask } from "./handleTask"
import { importSettingsWithFeedback } from "../core/config/importExport"
import { MdmService } from "../services/mdm/MdmService"
import { registerRipgrepDiagnosticCommand } from "../services/ripgrep/diagnostic"
import { createDiagnosticsReport } from "../services/diagnostics"

/**
 * Helper to get the visible ClineProvider instance or log if not found.
 */
export function getVisibleProviderOrLog(outputChannel: vscode.OutputChannel): ClineProvider | undefined {
	const visibleProvider = ClineProvider.getVisibleInstance()
	if (!visibleProvider) {
		outputChannel.appendLine("Cannot find any visible Roo Code instances.")
		return undefined
	}
	return visibleProvider
}

// Store panel references in both modes
let sidebarPanel: vscode.WebviewView | undefined = undefined
let tabPanel: vscode.WebviewPanel | undefined = undefined

// Tab panels that are still open. When the tracked panel closes, its dispose
// handler re-points the tracked ref at one of these: the remaining panel may
// not emit onDidChangeViewState (its own visibility did not change), so
// without this the tab-scoped title-bar commands and focusInput would be left
// without a target.
const liveTabPanels = new Set<vscode.WebviewPanel>()

/**
 * Test-only: clears the module-level registry so tab panels created by one
 * spec cannot leak into another's tracked-panel re-pointing.
 * @internal Exported for focused implementation tests.
 */
export function __resetLiveTabPanelsForTests(): void {
	liveTabPanels.clear()
}

/**
 * Test-only: the number of tab panels currently in the live registry, so a
 * spec can assert the cleanup of a failed or closed panel without probing
 * through a close of a live panel.
 * @internal Exported for focused implementation tests.
 */
export function __getLiveTabPanelCountForTests(): number {
	return liveTabPanels.size
}

// In-flight "open in editor" creation shared by overlapping calls: a
// double-click starts before the first call tracks its new panel, so
// concurrent callers must share one creation instead of racing to create
// two tab panels.
let pendingTabPanelCreation: Promise<ClineProvider> | undefined

/**
 * Get the currently active panel
 * @returns WebviewPanel或WebviewView
 * @internal Exported for focused implementation tests.
 */
export function getPanel(): vscode.WebviewPanel | vscode.WebviewView | undefined {
	return tabPanel || sidebarPanel
}

/**
 * Set panel references.
 *
 * The two refs are independent: each surface keeps its own ref for its whole
 * lifetime, so resolving the sidebar view never wipes a live tab panel (and
 * vice versa). Callers pass `undefined` only when the surface itself is
 * disposed (see the `onDidDispose` wiring in `openClineInNewTab`).
 */
export function setPanel(
	newPanel: vscode.WebviewPanel | vscode.WebviewView | undefined,
	type: "sidebar" | "tab",
): void {
	if (type === "sidebar") {
		sidebarPanel = newPanel as vscode.WebviewView
	} else {
		tabPanel = newPanel as vscode.WebviewPanel
	}
}

/**
 * The instance that owns the tracked tab panel, if it is still alive.
 *
 * Title-bar commands on the editor-tab surface use this instead of the
 * visible-instance heuristic, so a click on the tab's title bar always
 * targets that tab even when the sidebar is visible side-by-side.
 */
function getTabProvider(): ClineProvider | undefined {
	return tabPanel ? ClineProvider.getInstanceForView(tabPanel) : undefined
}

export type RegisterCommandOptions = {
	context: vscode.ExtensionContext
	outputChannel: vscode.OutputChannel
	provider: ClineProvider
}

export const registerCommands = (options: RegisterCommandOptions) => {
	const { context } = options

	for (const [id, callback] of Object.entries(getCommandsMap(options))) {
		const command = getCommand(id as CommandId)
		context.subscriptions.push(vscode.commands.registerCommand(command, callback))
	}

	context.subscriptions.push(registerRipgrepDiagnosticCommand())
}

// `showRipgrepDiagnostic` is registered separately by
// `registerRipgrepDiagnosticCommand` (above), which owns the OutputChannel
// lifecycle alongside the command registration, so it's intentionally
// excluded from this map.
//
// `never[]` deliberately lets callbacks with different parameters share one map
// type while rejecting direct calls with arguments. VS Code dispatches positional
// arguments dynamically; `unknown` requires callers to inspect returned values.
type CommandCallback = (...args: never[]) => unknown

// Posts each action in order to the target instance. Failures are logged
// (not thrown) with the handler-specific prefix so a failed post stays
// attributable in the output channel.
const postActions = (
	outputChannel: vscode.OutputChannel,
	target: ClineProvider,
	actions: readonly NonNullable<ExtensionMessage["action"]>[],
	logPrefix: string,
) => {
	for (const action of actions) {
		void target
			.postMessageToWebview({ type: "action", action })
			.catch((error) => outputChannel.appendLine(`[${logPrefix}] postMessageToWebview failed: ${error}`))
	}
}

const getCommandsMap = ({
	context,
	outputChannel,
	provider,
}: RegisterCommandOptions): Record<Exclude<CommandId, "showRipgrepDiagnostic">, CommandCallback> => ({
	activationCompleted: () => {},
	// The `view/title` menu is scoped to the sidebar view, so the click
	// origin of these handlers is the sidebar provider wired in at
	// activation (`provider`). Target it directly instead of the
	// visible-instance heuristic, which would follow the user's focus to a
	// tab instance when both surfaces are open side-by-side. The `*InTab`
	// variants serve the `editor/title` menu and target the tab instance
	// through `getTabProvider()` instead.
	plusButtonClicked: async () => {
		TelemetryService.instance.captureTitleButtonClicked("plus")

		await provider.evictCurrentTask()
		await provider.refreshWorkspace()
		await provider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
		// Send focusInput action immediately after chatButtonClicked
		// This ensures the focus happens after the view has switched
		await provider.postMessageToWebview({ type: "action", action: "focusInput" })
	},
	plusButtonClickedInTab: async () => {
		const tabProvider = getTabProvider()
		if (!tabProvider) {
			return
		}

		TelemetryService.instance.captureTitleButtonClicked("plus")

		await tabProvider.evictCurrentTask()
		await tabProvider.refreshWorkspace()
		await tabProvider.postMessageToWebview({ type: "action", action: "chatButtonClicked" })
		await tabProvider.postMessageToWebview({ type: "action", action: "focusInput" })
	},
	popoutButtonClicked: () => {
		TelemetryService.instance.captureTitleButtonClicked("popout")

		return openClineInNewTab({ context, outputChannel, webviewFocusTracker: provider.webviewFocusTracker })
	},
	openInNewTab: () =>
		openClineInNewTab({ context, outputChannel, webviewFocusTracker: provider.webviewFocusTracker }),
	settingsButtonClicked: () => {
		TelemetryService.instance.captureTitleButtonClicked("settings")

		// Also explicitly post the visibility message to trigger scroll reliably.
		postActions(outputChannel, provider, ["settingsButtonClicked", "didBecomeVisible"], "settingsButtonClicked")
	},
	settingsButtonClickedInTab: () => {
		const tabProvider = getTabProvider()
		if (!tabProvider) {
			return
		}

		TelemetryService.instance.captureTitleButtonClicked("settings")

		postActions(
			outputChannel,
			tabProvider,
			["settingsButtonClicked", "didBecomeVisible"],
			"settingsButtonClickedInTab",
		)
	},
	historyButtonClicked: () => {
		TelemetryService.instance.captureTitleButtonClicked("history")

		postActions(outputChannel, provider, ["historyButtonClicked"], "historyButtonClicked")
	},
	historyButtonClickedInTab: () => {
		const tabProvider = getTabProvider()
		if (!tabProvider) {
			return
		}

		TelemetryService.instance.captureTitleButtonClicked("history")

		postActions(outputChannel, tabProvider, ["historyButtonClicked"], "historyButtonClickedInTab")
	},
	marketplaceButtonClicked: () => {
		postActions(outputChannel, provider, ["marketplaceButtonClicked"], "marketplaceButtonClicked")
	},
	marketplaceButtonClickedInTab: () => {
		const tabProvider = getTabProvider()
		if (!tabProvider) {
			return
		}
		void tabProvider
			.postMessageToWebview({ type: "action", action: "marketplaceButtonClicked" })
			.catch((error) =>
				outputChannel.appendLine(`[marketplaceButtonClickedInTab] postMessageToWebview failed: ${error}`),
			)
	},
	newTask: (params: { prompt?: string } | null | undefined) => handleNewTask(params, provider.webviewFocusTracker),
	setCustomStoragePath: async () => {
		const { promptForCustomStoragePath } = await import("../utils/storage")
		await promptForCustomStoragePath()
	},
	importSettings: async (filePath?: string) => {
		const visibleProvider = getVisibleProviderOrLog(outputChannel)
		if (!visibleProvider) {
			return
		}

		await importSettingsWithFeedback(
			{
				providerSettingsManager: visibleProvider.providerSettingsManager,
				contextProxy: visibleProvider.contextProxy,
				customModesManager: visibleProvider.customModesManager,
				provider: visibleProvider,
			},
			filePath,
		)
	},
	createDiagnosticsReport: () =>
		createDiagnosticsReport({
			context,
			outputChannel,
			providers: ClineProvider.getAllInstances(),
		}),
	focusInput: async () => {
		try {
			await focusPanel(tabPanel, sidebarPanel)

			// Post to the surface focusPanel selected: the tab takes
			// selection priority, so the sidebar is targeted only when no
			// tab panel is tracked.
			if (tabPanel) {
				const tabProvider = getTabProvider()
				if (tabProvider) {
					await tabProvider.postMessageToWebview({ type: "action", action: "focusInput" })
				} else {
					// The tracked tab panel has no live provider (its instance was
					// disposed while the panel ref survived). focusPanel already
					// revealed the tab surface, so posting to the sidebar would
					// focus a surface that is not on screen: log the drop instead
					// of swallowing it silently.
					outputChannel.appendLine("focusInput: no live provider for the tracked tab panel; action dropped")
				}
			} else if (sidebarPanel) {
				await provider.postMessageToWebview({ type: "action", action: "focusInput" })
			}
		} catch (error) {
			outputChannel.appendLine(`Error focusing input: ${error}`)
		}
	},
	retryWebviewRecovery: async () => {
		await (ClineProvider.getVisibleInstance() ?? provider).retryWebviewRecovery()
	},
	focusPanel: async () => {
		try {
			await focusPanel(tabPanel, sidebarPanel)
		} catch (error) {
			outputChannel.appendLine(`Error focusing panel: ${error}`)
		}
	},
	acceptInput: () => {
		const visibleProvider = getVisibleProviderOrLog(outputChannel)

		if (!visibleProvider) {
			return
		}

		void visibleProvider
			.postMessageToWebview({ type: "acceptInput" })
			.catch((error) => outputChannel.appendLine(`[acceptInput] postMessageToWebview failed: ${error}`))
	},
	toggleAutoApprove: async () => {
		const visibleProvider = getVisibleProviderOrLog(outputChannel)

		if (!visibleProvider) {
			return
		}

		try {
			await visibleProvider.postMessageToWebview({
				type: "action",
				action: "toggleAutoApprove",
			})
		} catch (error) {
			outputChannel.appendLine(`[toggleAutoApprove] postMessageToWebview failed: ${error}`)
		}
	},
})

type OpenClineInNewTabOptions = {
	context: vscode.ExtensionContext
	outputChannel: vscode.OutputChannel
	webviewFocusTracker: WebviewFocusTracker
}

/**
 * The tab creation currently in flight, if any.
 *
 * The tab panel is tracked before the creation resolves, and the provider is bound to that
 * panel as soon as `resolveWebviewView` assigns the view, so while the creation is still
 * awaiting its webview the reuse check below already finds a provider whose creation can
 * still fail. Overlapping callers join this creation instead: they wait for its outcome,
 * including a rejection, instead of returning a provider whose tab never finished
 * initializing.
 */
let tabCreationInFlight: Promise<ClineProvider> | undefined = undefined

/**
 * Record a cleanup that failed after tab initialization already failed. Both
 * failures stay in one line so the reason the tab broke is not lost behind the
 * error its own teardown threw.
 */
const logInitFailureCleanupError = (
	what: string,
	cleanupError: unknown,
	initError: unknown,
	outputChannel: vscode.OutputChannel,
): void => {
	const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
	const cause = initError instanceof Error ? initError.message : String(initError)
	outputChannel.appendLine(
		`[openClineInNewTab] ${what} failed after initialization failure: ${reason} (initialization error: ${cause})`,
	)
}

export const openClineInNewTab = async (options: OpenClineInNewTabOptions) => {
	// Join a creation that is still in flight before looking at the tracked panel: its
	// provider is already registered on that panel while it initializes, so the reuse below
	// would hand this caller a provider whose creation can still reject, and the rejection
	// would reach nobody.
	if (tabCreationInFlight) {
		return tabCreationInFlight
	}

	// Reuse the tracked tab instead of opening a second one: a repeated
	// "Open in editor" click reveals the existing tab's panel.
	if (tabPanel) {
		const existingProvider = ClineProvider.getInstanceForView(tabPanel)
		if (existingProvider) {
			await tabPanel.reveal()
			await existingProvider.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
			return existingProvider
		}
	}

	const creation = createClineTab(options)
	tabCreationInFlight = creation

	try {
		return await creation
	} finally {
		// Cleared for every outcome, so a failed creation cannot wedge the next click.
		if (tabCreationInFlight === creation) {
			tabCreationInFlight = undefined
		}
	}
}

const createClineTab = async ({ context, outputChannel, webviewFocusTracker }: OpenClineInNewTabOptions) => {
	// (This example uses webviewProvider activation event which is necessary to
	// deserialize cached webview, but since we use retainContextWhenHidden, we
	// don't need to use that event).
	// https://github.com/microsoft/vscode-extension-samples/blob/main/webview-sample/src/extension.ts
	const contextProxy = await ContextProxy.getInstance(context)

	// Get the existing MDM service instance to ensure consistent policy enforcement
	let mdmService: MdmService | undefined
	try {
		mdmService = MdmService.getInstance()
	} catch {
		// MDM service not initialized, which is fine - extension can work without it
		mdmService = undefined
	}

	const tabProvider = new ClineProvider(
		context,
		outputChannel,
		"editor",
		contextProxy,
		webviewFocusTracker,
		mdmService,
	)
	const lastCol = Math.max(...vscode.window.visibleTextEditors.map((editor) => editor.viewColumn || 0))

	// Check if there are any visible text editors, otherwise open a new group
	// to the right.
	const hasVisibleEditors = vscode.window.visibleTextEditors.length > 0

	if (!hasVisibleEditors) {
		await vscode.commands.executeCommand("workbench.action.newGroupRight")
	}

	// With no editors visible the panel must land in the group newGroupRight just
	// created, which that command makes the active group. Hardcoding ViewColumn.Two
	// re-targets whatever group two already is - a second Zoo panel when one is open
	// there - and leaves the newly created group empty, so repeated requests pile up
	// empty groups instead of hosting panels in them.
	const targetCol = hasVisibleEditors ? Math.max(lastCol + 1, 1) : vscode.ViewColumn.Active

	const newPanel = vscode.window.createWebviewPanel(ClineProvider.tabPanelId, "Zoo Code", targetCol, {
		enableScripts: true,
		retainContextWhenHidden: true,
		localResourceRoots: [context.extensionUri],
	})

	// Save as tab type panel.
	setPanel(newPanel, "tab")

	// TODO: Use better svg icon with light and dark variants (see
	// https://stackoverflow.com/questions/58365687/vscode-extension-iconpath).
	newPanel.iconPath = {
		light: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_light.png"),
		dark: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_dark.png"),
	}

	// Register the panel's listeners before resolving the webview: the cleanup below
	// guards on state this creation owns, and the dispose listener is the only thing
	// that would ever clear the tracked panel if the rejection were left unhandled.
	// Add listener for visibility changes to notify webview
	newPanel.onDidChangeViewState(
		(e) => {
			const panel = e.webviewPanel
			if (panel.visible) {
				panel.webview.postMessage({ type: "action", action: "didBecomeVisible" }) // Use the same message type as in SettingsView.tsx
			}
		}

	// Handle panel closing events.
	newPanel.onDidDispose(
		() => {
			// A recovery may already have installed a replacement panel.
			if (tabPanel === newPanel) setPanel(undefined, "tab")
		},
		null,
		context.subscriptions, // Also register dispose listener
	)

		// Get the existing MDM service instance to ensure consistent policy enforcement
		let mdmService: MdmService | undefined
		try {
			mdmService = MdmService.getInstance()
		} catch (error) {
			// MDM service not initialized, which is fine - extension can work without it
			mdmService = undefined
		}

		const tabProvider = new ClineProvider(context, outputChannel, "editor", contextProxy, mdmService)
		const lastCol = Math.max(...vscode.window.visibleTextEditors.map((editor) => editor.viewColumn || 0))

		// Check if there are any visible text editors, otherwise open a new group
		// to the right.
		const hasVisibleEditors = vscode.window.visibleTextEditors.length > 0

		if (!hasVisibleEditors) {
			await vscode.commands.executeCommand("workbench.action.newGroupRight")
		}

		const targetCol = hasVisibleEditors ? Math.max(lastCol + 1, 1) : vscode.ViewColumn.Two

		const newPanel = vscode.window.createWebviewPanel(ClineProvider.tabPanelId, "Zoo Code", targetCol, {
			enableScripts: true,
			retainContextWhenHidden: true,
			localResourceRoots: [context.extensionUri],
		})

		// Save as tab type panel.
		setPanel(newPanel, "tab")

		// TODO: Use better svg icon with light and dark variants (see
		// https://stackoverflow.com/questions/58365687/vscode-extension-iconpath).
		newPanel.iconPath = {
			light: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_light.png"),
			dark: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_dark.png"),
		}

		await tabProvider.resolveWebviewView(newPanel)

		// Add listener for visibility changes to notify webview
		newPanel.onDidChangeViewState(
			(e) => {
				const panel = e.webviewPanel
				if (panel.visible) {
					panel.webview.postMessage({ type: "action", action: "didBecomeVisible" }) // Use the same message type as in SettingsView.tsx
				}
			},
			null, // First null is for `thisArgs`
			context.subscriptions, // Register listener for disposal
		)

		// Handle panel closing events.
		newPanel.onDidDispose(
			() => {
				setPanel(undefined, "tab")
			},
			null,
			context.subscriptions, // Also register dispose listener
		)

		// Lock the editor group so clicking on files doesn't open them over the panel.
		await delay(100)
		await vscode.commands.executeCommand("workbench.action.lockEditorGroup")

		return tabProvider
	})()

	pendingTabPanelCreation = creation

	try {
		return await creation
	} finally {
		// Clear once settled (success or failure) so the next call starts
		// fresh: the reuse path in createTabPanelUnlocked then takes over
		// for the tracked panel. Guard the clear so this settlement cannot
		// clobber a replacement already stored in the slot. That clobber is
		// unreachable in single-threaded settlement order: while the slot
		// holds this in-flight creation, every other caller receives that
		// same promise (guard above), so no replacement can be stored before
		// this finally block runs — the equality check pins the invariant.
		if (pendingTabPanelCreation === creation) {
			pendingTabPanelCreation = undefined
		}
	}
}

// The unserialized tab-creation body. Only openClineInNewTab may call it,
// after it has stored the shared in-flight promise.
const createTabPanelUnlocked = async ({ context, outputChannel }: Omit<RegisterCommandOptions, "provider">) => {
	// Reuse the tracked tab instead of opening a second one: a repeated
	// "Open in editor" click reveals the existing tab's panel.
	if (tabPanel) {
		const existingProvider = ClineProvider.getInstanceForView(tabPanel)
		if (existingProvider) {
			await tabPanel.reveal()
			await existingProvider.postMessageToWebview({ type: "action", action: "didBecomeVisible" })
			return existingProvider
		}
	}

	return createClineTabPanel({ context, outputChannel })
}

/**
 * Create a fresh "Zoo Code" tab panel and provider.
 *
 * Unlike `openClineInNewTab`, this never reuses the tracked tab: callers that
 * must not evict the task an existing tab is already serving (such as
 * `API.startNewTask({ newTab: true })`) get a new surface here so concurrent
 * tab tasks stay independent. The UI "Open in editor" button keeps the
 * single-tab reuse behavior.
 */
export const createClineTabPanel = async ({ context, outputChannel }: Omit<RegisterCommandOptions, "provider">) => {
	// (This example uses webviewProvider activation event which is necessary to
	// deserialize cached webview, but since we use retainContextWhenHidden, we
	// don't need to use that event).
	// https://github.com/microsoft/vscode-extension-samples/blob/main/webview-sample/src/extension.ts
	const contextProxy = await ContextProxy.getInstance(context)
	const codeIndexManager = CodeIndexManager.getInstance(context)

	// Get the existing MDM service instance to ensure consistent policy enforcement
	let mdmService: MdmService | undefined
	try {
		mdmService = MdmService.getInstance()
	} catch (error) {
		// MDM service unavailable: log the fallback and continue without it.
		outputChannel.appendLine(`[openClineInNewTab] MDM service unavailable, continuing without it: ${error}`)
		mdmService = undefined
	}

	const tabProvider = new ClineProvider(context, outputChannel, "editor", contextProxy, mdmService)
	const lastCol = Math.max(...vscode.window.visibleTextEditors.map((editor) => editor.viewColumn || 0))

	// Check if there are any visible text editors, otherwise open a new group
	// to the right.
	const hasVisibleEditors = vscode.window.visibleTextEditors.length > 0

	if (!hasVisibleEditors) {
		await vscode.commands.executeCommand("workbench.action.newGroupRight")
	}

	const targetCol = hasVisibleEditors ? Math.max(lastCol + 1, 1) : vscode.ViewColumn.Two

	const newPanel = vscode.window.createWebviewPanel(ClineProvider.tabPanelId, "Zoo Code", targetCol, {
		enableScripts: true,
		retainContextWhenHidden: true,
		localResourceRoots: [context.extensionUri],
	})

	// Save as tab type panel.
	setPanel(newPanel, "tab")
	liveTabPanels.add(newPanel)

	// TODO: Use better svg icon with light and dark variants (see
	// https://stackoverflow.com/questions/58365687/vscode-extension-iconpath).
	newPanel.iconPath = {
		light: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_light.png"),
		dark: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "panel_dark.png"),
	}

	// Register the cleanup listeners before the first initialization await: a
	// close that lands while resolveWebviewView is still running must be able
	// to find the tracked-ref re-pointing already installed, or the panel
	// would stay tracked (and the provider registered) after disposal.
	// Add listener for visibility changes to notify webview
	newPanel.onDidChangeViewState(
		(e) => {
			const panel = e.webviewPanel
			// Re-point the tracked tab ref at the panel the user is actually
			// looking at: several tab panels can stay visible at once, but
			// only the active one is the current tab, and the title-bar
			// commands must resolve that instance, not the last created one.
			if (panel.active) {
				setPanel(panel, "tab")
			}
			if (panel.visible) {
				panel.webview.postMessage({ type: "action", action: "didBecomeVisible" }) // Use the same message type as in SettingsView.tsx
			}
		},
		null, // First null is for `thisArgs`
		context.subscriptions, // Register listener for disposal
	)

	// Drop a tab panel from the live registry. Re-point the tracked ref at the best
	// remaining live tab: an active panel first, then a visible one, then any remaining
	// panel — a panel can be open but hidden behind another editor group (neither active
	// nor visible), and clearing the tracked ref would let the next open create a second
	// panel instead of revealing the one already serving a task. The identity guard keeps
	// a late disposal of an already-replaced panel from clobbering the replacement's ref.
	const untrackNewPanel = () => {
		liveTabPanels.delete(newPanel)
		if (tabPanel === newPanel) {
			const remaining =
				[...liveTabPanels].find((panel) => panel.active) ||
				[...liveTabPanels].find((panel) => panel.visible) ||
				[...liveTabPanels][0]
			setPanel(remaining, "tab")
		}
	}

	// Handle panel closing events: clear the tracked ref only if this panel
	// is still the tracked one, so a late disposal of an already-replaced
	// panel cannot clobber the replacement's ref.
	newPanel.onDidDispose(untrackNewPanel, null, context.subscriptions) // Also register dispose listener

	try {
		await tabProvider.resolveWebviewView(newPanel)
	} catch (error) {
		// Initialization failed: drop the half-registered panel from the live
		// registry and dispose the provider so the failed surface leaves no
		// listeners or state behind. Disposing the provider disposes the panel
		// (resolveWebviewView assigns this.view before its first await), whose
		// disposal listener (installed above) then re-points the tracked ref at
		// the best remaining live panel - or clears it when none remains.
		// Clearing the ref here first would make that handler skip the
		// re-pointing and leave getTabProvider() undefined while another tab
		// panel is still open. A user close that landed during initialization
		// already ran that handler.
		liveTabPanels.delete(newPanel)
		try {
			await tabProvider.dispose()
		} catch (cleanupError) {
			// A cleanup rejection (e.g. an MCP client whose disposal throws) must
			// not replace the initialization error the caller is about to see;
			// dispose()'s finally path has already deregistered the provider.
			tabProvider.log(
				`Tab provider cleanup after failed init also failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
			)
		}
		throw error
	}

	// A rejected resolve leaves a panel whose webview never came up: dispose
	// it so the handler above removes it from liveTabPanels and re-points or
	// clears the tracked ref, then rethrow so the command handler observes
	// the same failure as before the guard existed.
	try {
		await tabProvider.resolveWebviewView(newPanel)
	} catch (error) {
		newPanel.dispose()
		// Dispose the provider too. Its own onDidDispose handler (the one
		// resolveWebviewView registers that calls this.dispose()) is only
		// registered after that method's awaited getHtmlContent/getState
		// calls, so a rejection before that point would otherwise strand the
		// provider in ClineProvider.activeInstances with its constructor-time
		// resources alive. The second dispose of the panel is a no-op, and a
		// failing provider dispose must not mask the original resolve error.
		await tabProvider
			.dispose()
			.catch((disposeError) =>
				outputChannel.appendLine(`[openClineInNewTab] provider dispose failed: ${disposeError}`),
			)
		throw error
	}

	// Add listener for visibility changes to notify webview
	newPanel.onDidChangeViewState(
		(e) => {
			const panel = e.webviewPanel
			// Re-point the tracked tab ref at the panel the user is actually
			// looking at: several tab panels can stay visible at once, but
			// only the active one is the current tab, and the title-bar
			// commands must resolve that instance, not the last created one.
			if (panel.active) {
				setPanel(panel, "tab")
			}
			if (panel.visible) {
				panel.webview.postMessage({ type: "action", action: "didBecomeVisible" }) // Use the same message type as in SettingsView.tsx
			}
		},
		null, // First null is for `thisArgs`
		context.subscriptions, // Register listener for disposal
	)

	// Lock the editor group so clicking on files doesn't open them over the panel.
	// This step runs after the panel and provider are live, so a failure here must
	// release them the same way the resolve-failure branch above does: otherwise the
	// caller sees a rejected creation while the panel stays open with a registered
	// provider behind it.
	await delay(100)
	try {
		await vscode.commands.executeCommand("workbench.action.lockEditorGroup")
	} catch (error) {
		newPanel.dispose()
		liveTabPanels.delete(newPanel)
		await tabProvider
			.dispose()
			.catch((disposeError) =>
				outputChannel.appendLine(
					`[openClineInNewTab] provider dispose failed after a group-lock failure: ${disposeError}`,
				),
			)
		throw error
	}

	return tabProvider
}
