import * as vscode from "vscode"
import { getNonce } from "../webview/getNonce"
import { getUri } from "../webview/getUri"
import { subagents } from "./manager"

type GetTask = () => { readonly taskId: string } | undefined
let panel: { reveal: (getTask: GetTask) => void } | undefined

export function showSubagents(context: vscode.ExtensionContext, getTask: GetTask) {
	if (panel) {
		panel.reveal(getTask)
		return
	}
	const assets = ["webview-ui", "build", "assets"]
	const current = vscode.window.createWebviewPanel(
		"zoo-code.subagents",
		vscode.env.language.startsWith("ko") ? "서브 에이전트" : "Subagents",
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
			current.reveal()
			send()
		},
	}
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
		receiver.dispose()
		panel = undefined
	})
	const nonce = getNonce()
	const uri = (file: string) => getUri(webview, context.extensionUri, [...assets, file])
	webview.html = `<!DOCTYPE html><html lang="${vscode.env.language.startsWith("ko") ? "ko" : "en"}"><head>
 <meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}' 'strict-dynamic';">
 <link rel="stylesheet" href="${uri("index.css")}"></head>
 <body data-subagents="true"><div id="root"></div><script type="module" nonce="${nonce}" src="${uri("index.js")}"></script></body></html>`
}
