import * as vscode from "vscode"
import i18next, { changeLanguage } from "../../../i18n"
import enCommon from "../../../i18n/locales/en/common.json"
import jaCommon from "../../../i18n/locales/ja/common.json"
import koCommon from "../../../i18n/locales/ko/common.json"
import ptBrCommon from "../../../i18n/locales/pt-BR/common.json"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { subagents } from "../manager"
import { showSubagents, updateSubagentsLanguage } from "../panel"

const surface = vi.hoisted(() => ({
	receive: vi.fn<(message: unknown) => void>(),
	close: vi.fn<() => void>(),
	post: vi.fn(),
	reveal: vi.fn(),
	dispose: vi.fn(),
	panel: undefined as { title: string; webview: { html: string } } | undefined,
}))

vi.mock("vscode", () => ({
	env: { language: "ko" },
	ViewColumn: { Beside: 2 },
	Uri: { joinPath: () => "/assets" },
	window: {
		createWebviewPanel: (_viewType: string, title: string) => {
			const webview = {
				html: "",
				cspSource: "vscode-resource:",
				asWebviewUri: (path: string) => path,
				postMessage: surface.post,
				onDidReceiveMessage: (listener: (message: unknown) => void) => {
					surface.receive.mockImplementation(listener)
					return { dispose: surface.dispose }
				},
			}
			surface.panel = { title, webview }
			return {
				get title() {
					return surface.panel!.title
				},
				set title(next: string) {
					surface.panel!.title = next
				},
				reveal: surface.reveal,
				onDidDispose: (listener: () => void) => surface.close.mockImplementation(listener),
				webview,
			}
		},
	},
}))

beforeAll(() => {
	for (const [lng, common] of [
		["en", enCommon],
		["ko", koCommon],
		["ja", jaCommon],
		["pt-BR", ptBrCommon],
	] as const) {
		i18next.addResourceBundle(lng, "common", common, true, true)
	}
})

beforeEach(() => {
	vi.clearAllMocks()
	surface.panel = undefined
	;(vscode.env as { language: string }).language = "ko"
})

it("restores the panel without interrupting workers and stops only a visible run", async () => {
	const owner = { taskId: "parent" }
	const context = makeExtensionContext()
	subagents.configure(true, 2)
	try {
		const worker = (signal: AbortSignal) =>
			new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("late")))
		const first = subagents.spawn(owner, "a", "first", worker)
		const second = subagents.spawn(owner, "b", "second", worker)
		const queued = subagents.spawn(owner, "c", "third", async () => "answer")
		showSubagents(context, () => owner)
		showSubagents(context, () => owner)
		expect(surface.reveal).toHaveBeenCalledOnce()
		surface.receive({ type: "stopSubagent", text: first })
		expect(subagents.status(owner, [first])[0].state).toBe("running")
		surface.receive({ type: "subagentMonitorReady" })
		surface.close()
		expect(surface.dispose).toHaveBeenCalledOnce()
		showSubagents(context, () => owner)
		surface.receive({ type: "subagentMonitorReady" })
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: subagents.snapshots() })
		const waiting = subagents.wait(owner, [first, queued], "all", 1000)
		surface.receive({ type: "stopSubagent", text: first })
		expect((await waiting).agents.map((agent) => agent.state)).toEqual(["cancelled", "succeeded"])
		expect(subagents.status(owner, [second])[0].state).toBe("running")
	} finally {
		surface.close()
		subagents.release(owner)
	}
})

it("updates Finished when an open monitor switches to a restored chat", async () => {
	vi.useFakeTimers()
	const context = makeExtensionContext()
	const owner = { taskId: "parent" }
	let current: typeof owner | undefined
	const message = { type: "ask" as const, ask: "tool" as const, ts: 1 }
	try {
		subagents.configure(true, 1)
		const id = subagents.spawn(owner, "a", "Review", async () => "answer", message)
		const { agents } = await subagents.wait(owner, [id], "all", 1000)
		subagents.release(owner)
		showSubagents(context, () => current)
		surface.receive({ type: "subagentMonitorReady" })
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: [] })

		current = { ...owner }
		subagents.restore(current, [structuredClone(message)], [])
		await vi.advanceTimersByTimeAsync(100)
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents })
		surface.receive({ type: "stopSubagent", text: id })
		expect(subagents.snapshots(current)).toEqual(agents)

		showSubagents(context, () => ({ taskId: "another" }))
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: [] })
	} finally {
		surface.close()
		subagents.release(owner)
		vi.useRealTimers()
	}
})

it.each([
	{ savedLanguage: "ko", vscodeLanguage: "en", expectedLang: "ko", expectedTitle: "서브 에이전트" },
	{ savedLanguage: "en", vscodeLanguage: "ko", expectedLang: "en", expectedTitle: "Subagents" },
	{ savedLanguage: "ja", vscodeLanguage: "en", expectedLang: "ja", expectedTitle: "サブエージェント" },
	{ savedLanguage: undefined, vscodeLanguage: "pt-br", expectedLang: "pt-BR", expectedTitle: "Subagentes" },
	{ savedLanguage: undefined, vscodeLanguage: "xx-unsupported", expectedLang: "en", expectedTitle: "Subagents" },
])(
	"resolves saved=$savedLanguage with vscode=$vscodeLanguage to $expectedLang",
	({ savedLanguage, vscodeLanguage, expectedLang, expectedTitle }) => {
		;(vscode.env as { language: string }).language = vscodeLanguage
		const context = makeExtensionContext()
		vi.mocked(context.globalState.get).mockImplementation((key: string) =>
			key === "language" ? savedLanguage : undefined,
		)
		try {
			showSubagents(context, () => undefined)
			expect(surface.panel?.title).toBe(expectedTitle)
			expect(surface.panel?.webview.html).toContain(`<html lang="${expectedLang}">`)
			surface.receive({ type: "subagentMonitorReady" })
			expect(surface.post).toHaveBeenCalledWith({ type: "subagentLanguage", language: expectedLang })
		} finally {
			surface.close()
		}
	},
)

it("updates title and notifies the webview when saved language changes while open", () => {
	;(vscode.env as { language: string }).language = "ko"
	const context = makeExtensionContext()
	let saved: string | undefined = "en"
	vi.mocked(context.globalState.get).mockImplementation((key: string) => (key === "language" ? saved : undefined))
	changeLanguage("en")
	try {
		showSubagents(context, () => undefined)
		expect(surface.panel?.title).toBe("Subagents")
		surface.receive({ type: "subagentMonitorReady" })

		saved = "ja"
		changeLanguage("ja")
		expect(surface.panel?.title).toBe("サブエージェント")
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentLanguage", language: "ja" })

		surface.close()
		const callsAfterClose = surface.post.mock.calls.length
		changeLanguage("ko")
		expect(surface.post).toHaveBeenCalledTimes(callsAfterClose)
	} finally {
		surface.close()
	}
})

it("applies direct saved-language updates and re-reads saved language on reveal", () => {
	;(vscode.env as { language: string }).language = "en"
	const context = makeExtensionContext()
	let saved: string | undefined = "en"
	vi.mocked(context.globalState.get).mockImplementation((key: string) => (key === "language" ? saved : undefined))
	try {
		showSubagents(context, () => undefined)
		surface.receive({ type: "subagentMonitorReady" })

		updateSubagentsLanguage("ko")
		expect(surface.panel?.title).toBe("서브 에이전트")
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentLanguage", language: "ko" })

		// Invalid values are ignored
		const callsBeforeInvalid = surface.post.mock.calls.length
		updateSubagentsLanguage("xx-not-a-language")
		expect(surface.post).toHaveBeenCalledTimes(callsBeforeInvalid)

		// Saved language changed in storage without i18next event; reveal picks it up
		saved = "ja"
		showSubagents(context, () => undefined)
		expect(surface.panel?.title).toBe("サブエージェント")
		expect(surface.post).toHaveBeenCalledWith({ type: "subagentLanguage", language: "ja" })
	} finally {
		surface.close()
	}
})
