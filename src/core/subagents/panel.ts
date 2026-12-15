import * as vscode from "vscode"
import { isLanguage, type Language } from "@roo-code/types"
import i18next, { t } from "../../i18n"
import { formatLanguage } from "../../shared/language"
import { getNonce } from "../webview/getNonce"
import { getUri } from "../webview/getUri"
import { subagents } from "./manager"

type GetTask = () => { readonly taskId: string } | undefined
let panel: { reveal: (getTask: GetTask) => void; setLanguage: (language: Language) => void } | undefined

function normalizeLanguage(value: unknown): Language | undefined {
	if (typeof value !== "string" || !value) return undefined
	const formatted = value.replace(/-(\w+)$/, (_, region) => `-${region.toUpperCase()}`)
	return isLanguage(formatted) ? formatted : undefined
}

function resolveLanguage(context: vscode.ExtensionContext): Language {
	return normalizeLanguage(context.globalState.get("language")) ?? formatLanguage(vscode.env.language)
}

function panelTitle(language: Language): string {
	return t("common:subagents.title", { lng: language })
}

export function updateSubagentsLanguage(language?: unknown) {
	const next = normalizeLanguage(language)
	if (next) panel?.setLanguage(next)
}

export function showSubagents(context: vscode.ExtensionContext, getTask: GetTask) {
	if (panel) {
		panel.reveal(getTask)
		return
	}
	let language = resolveLanguage(context)
	const assets = ["webview-ui", "build", "assets"]
	const current = vscode.window.createWebviewPanel(
		"zoo-code.subagents",
		panelTitle(language),
		vscode.ViewColumn.Beside,
		{ enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, ...assets)] },
	)
	const { webview } = current
	let ready = false
	let visible = new Set<string>()
	let timer: ReturnType<typeof setTimeout> | undefined
	const send = () => {
		if (!ready) return
		const agents = subagents.snapshots(getTask())
		visible = new Set(agents.filter((agent) => agent.ended === undefined).map((agent) => agent.id))
		void webview.postMessage({ type: "subagentSnapshot", agents })
	}
	panel = {
		reveal(nextTask) {
			getTask = nextTask
			panel?.setLanguage(resolveLanguage(context))
			current.reveal()
			send()
		},
		setLanguage(next) {
			if (next === language) return
			language = next
			current.title = panelTitle(language)
			if (ready) void webview.postMessage({ type: "subagentLanguage", language })
		},
	}
	const onLanguageChanged = (next: string) => {
		panel?.setLanguage(normalizeLanguage(next) ?? formatLanguage(vscode.env.language))
	}
	i18next.on("languageChanged", onLanguageChanged)
	const unsubscribe = subagents.subscribe(() => {
		if (!timer)
			timer = setTimeout(() => {
				timer = undefined
				send()
			}, 100)
	})
	const receiver = webview.onDidReceiveMessage((message: unknown) => {
		if (!message || typeof message !== "object" || !("type" in message)) return
		if (message.type === "subagentMonitorReady") {
			ready = true
			void webview.postMessage({ type: "subagentLanguage", language })
			send()
		}
		if (
			message.type === "stopSubagent" &&
			"text" in message &&
			typeof message.text === "string" &&
			visible.has(message.text)
		) {
			if (subagents.snapshots().some((agent) => agent.id === message.text)) subagents.stop(message.text)
		}
	})
	current.onDidDispose(() => {
		clearTimeout(timer)
		unsubscribe()
		i18next.off("languageChanged", onLanguageChanged)
		receiver.dispose()
		panel = undefined
	})
	const nonce = getNonce()
	const uri = (file: string) => getUri(webview, context.extensionUri, [...assets, file])
	webview.html = `<!DOCTYPE html><html lang="${language}"><head>
 <meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}' 'strict-dynamic';">
 <link rel="stylesheet" href="${uri("index.css")}"></head>
 <body data-subagents="true"><div id="root"></div><script type="module" nonce="${nonce}" src="${uri("index.js")}"></script></body></html>`
}
