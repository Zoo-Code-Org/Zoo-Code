import * as assert from "assert"
import * as fs from "fs/promises"
import * as path from "path"
import * as vscode from "vscode"

import {
	DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS,
	DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD,
	RooCodeEventName,
	type ClineMessage,
	type RooCodeSettings,
} from "@roo-code/types"

import { waitFor, waitUntilCompleted } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"
import {
	CATALOG_SERVER_NAME,
	DYNAMIC_LOAD_CALL_IDS,
	DYNAMIC_LOAD_PROMPTS,
	catalogToolName,
	catalogTools,
} from "./fixtures/mcp-catalog"

type JournalEntry = {
	timestamp?: number
	body?: {
		messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
		tools?: Array<{ function?: { name?: string } }>
	}
}

const allCatalogNames = catalogTools.map(({ name }) => catalogToolName(name)).sort()
const defaults: RooCodeSettings = {
	"mcp.dynamicLoad.threshold": DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD,
	"mcp.dynamicLoad.initialK": DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K,
	"mcp.dynamicLoad.searchTurns": DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS,
	"mcp.dynamicLoad.searchK": DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K,
}

const text = (content: unknown) =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part: { text?: string }) => part?.text ?? "").join("")
			: ""

const toolNames = (entry: JournalEntry) => (entry.body?.tools ?? []).map((tool) => tool.function?.name ?? "")
const mcpToolNames = (entry: JournalEntry) =>
	toolNames(entry)
		.filter((name) => name.startsWith("mcp--"))
		.sort()

async function journal(): Promise<JournalEntry[]> {
	const response = await fetch(`${process.env.AIMOCK_URL}/__aimock/journal`)
	return (await response.json()) as JournalEntry[]
}

async function findRequest(matches: (entry: JournalEntry) => boolean): Promise<JournalEntry> {
	let found: JournalEntry | undefined
	await waitFor(async () => {
		found = (await journal()).find(matches)
		return found !== undefined
	})
	return found!
}

const lastUserTextIncludes = (marker: string) => (entry: JournalEntry) => {
	const users = (entry.body?.messages ?? []).filter((message) => message.role === "user")
	return text(users.at(-1)?.content).includes(marker)
}

const hasToolResult = (toolCallId: string) => (entry: JournalEntry) =>
	(entry.body?.messages ?? []).some((message) => message.role === "tool" && message.tool_call_id === toolCallId)

suite("Dynamic MCP tool loading", function () {
	setDefaultSuiteTimeout(this)

	let rooDir: string

	async function runTask(prompt: string, settings: RooCodeSettings) {
		const api = globalThis.api
		return waitUntilCompleted({
			api,
			start: () =>
				api.startNewTask({
					configuration: {
						mode: "code",
						autoApprovalEnabled: true,
						alwaysAllowMcp: true,
						mcpEnabled: true,
						enableCheckpoints: false,
						...settings,
					},
					text: prompt,
				}),
			timeout: 45_000,
		})
	}

	suiteSetup(async () => {
		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "No workspace folder found")
		assert.ok(process.env.AIMOCK_URL, "AIMOCK_URL must be set for journal assertions")
		rooDir = path.join(workspaceDir, ".roo")
		const readyFile = path.join(workspaceDir, "mcp-dynamic-load-fixture", "ready")
		await fs.rm(readyFile, { force: true })
		await fs.mkdir(rooDir, { recursive: true })
		await fs.writeFile(
			path.join(rooDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					[CATALOG_SERVER_NAME]: {
						command: process.env.npm_node_execpath ?? "node",
						args: [path.join(__dirname, "fixtures", "catalog-mcp-server.js")],
						env: { MCP_TEST_READY_FILE: readyFile },
						alwaysAllow: catalogTools.map(({ name }) => name),
					},
				},
			}),
		)
		await waitFor(
			() =>
				fs.access(readyFile).then(
					() => true,
					() => false,
				),
			{ timeout: 30_000 },
		)
	})

	suiteTeardown(async () => {
		await globalThis.api.setConfiguration(defaults).catch(() => {})
		await globalThis.api.clearCurrentTask().catch(() => {})
		await fs.rm(rooDir, { recursive: true, force: true })
		await fs.rm(path.join(path.dirname(rooDir), "mcp-dynamic-load-fixture"), { recursive: true, force: true })
	})

	test("sends every allowed MCP tool when the mode has no more tools than the default threshold", async () => {
		await runTask(DYNAMIC_LOAD_PROMPTS.ungated, defaults)
		const request = await findRequest(lastUserTextIncludes(DYNAMIC_LOAD_PROMPTS.ungated))
		assert.deepStrictEqual(mcpToolNames(request), allCatalogNames)
		assert.ok(!toolNames(request).includes("mcp_load"), "mcp_load must not be offered below the threshold")
	})

	test("sends every allowed MCP tool when Search turns is 0", async () => {
		const marker = `${DYNAMIC_LOAD_PROMPTS.ungated} (search turns 0)`
		await runTask(marker, { ...defaults, "mcp.dynamicLoad.threshold": 3, "mcp.dynamicLoad.searchTurns": 0 })
		const request = await findRequest(lastUserTextIncludes(marker))
		assert.deepStrictEqual(mcpToolNames(request), allCatalogNames)
		assert.ok(!toolNames(request).includes("mcp_load"), "Search turns 0 must turn off mcp_load")
	})

	test("gates the tools, attaches the named tool with mcp_load, and keeps the selection on resume", async () => {
		const api = globalThis.api
		const gated: RooCodeSettings = {
			"mcp.dynamicLoad.threshold": 3,
			"mcp.dynamicLoad.initialK": 1,
			"mcp.dynamicLoad.searchTurns": 1,
			"mcp.dynamicLoad.searchK": 1,
		}
		const taskId = await runTask(DYNAMIC_LOAD_PROMPTS.gated, gated)

		const first = await findRequest(lastUserTextIncludes(DYNAMIC_LOAD_PROMPTS.gated))
		assert.ok(toolNames(first).includes("mcp_load"), "a gated build must offer mcp_load")
		assert.deepStrictEqual(mcpToolNames(first), [catalogToolName("jira_count_tickets")])
		const searchTickets = catalogToolName("jira_search_tickets")
		assert.ok(!mcpToolNames(first).includes(searchTickets), "the first build must leave the named tool unattached")

		const afterLoad = await findRequest(hasToolResult(DYNAMIC_LOAD_CALL_IDS.load))
		assert.deepStrictEqual(mcpToolNames(afterLoad), [...mcpToolNames(first), searchTickets].sort())

		const saved = (await api.getTaskHistoryItem(taskId))?.attachedMcpToolNames?.slice().sort()
		assert.deepStrictEqual(saved, mcpToolNames(afterLoad))

		while (api.getCurrentTaskStack().length > 0) await api.clearCurrentTask()
		let resumeAsked = false
		const onMessage = ({ taskId: id, message }: { taskId: string; message: ClineMessage }) => {
			if (id === taskId && message.type === "ask" && message.ask?.startsWith("resume")) resumeAsked = true
		}
		api.on(RooCodeEventName.Message, onMessage)
		try {
			await api.resumeTask(taskId)
			await waitFor(() => resumeAsked, { timeout: 30_000 })
		} finally {
			api.off(RooCodeEventName.Message, onMessage)
		}
		const resumedDone = waitUntilCompleted({ api, taskId, timeout: 45_000 })
		await api.sendMessage(DYNAMIC_LOAD_PROMPTS.resumed)
		await resumedDone
		const resumed = await findRequest(lastUserTextIncludes(DYNAMIC_LOAD_PROMPTS.resumed))
		assert.deepStrictEqual(mcpToolNames(resumed), saved, "a resumed task must send the saved selection")
	})
})
