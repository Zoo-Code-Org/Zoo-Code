import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import * as os from "os"
import * as nodePath from "path"
import * as nodeFs from "fs/promises"
import * as vscode from "vscode"
import type { ClineProvider } from "../ClineProvider"
import { webviewMessageHandler } from "../webviewMessageHandler"

vi.mock("../../../api/providers/fetchers/modelCache")

vi.mock("../../../i18n", () => ({
	// Echo the key so error-path assertions stay exact without a catalogue.
	t: vi.fn((key: string) => key),
	changeLanguage: vi.fn(),
}))

vi.mock("../../../integrations/misc/open-file", () => ({
	openFile: vi.fn(async () => undefined),
}))

vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
		showWarningMessage: vi.fn(),
		showInformationMessage: vi.fn(),
	},
	workspace: {
		workspaceFolders: [] as { uri: { fsPath: string } }[],
		getConfiguration: vi.fn(() => ({ get: vi.fn(), update: vi.fn() })),
	},
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	Uri: {
		parse: vi.fn((str: string) => ({ toString: () => str })),
		file: vi.fn((path: string) => ({ fsPath: path })),
	},
	env: { openExternal: vi.fn(), clipboard: { writeText: vi.fn() } },
	commands: { executeCommand: vi.fn() },
}))

const recoveredSettings = { mcpServers: { recovered: { command: "node", args: ["server.js"] } } }
const peerSettings = { mcpServers: { peer: { command: "python", args: ["mcp.py"] } } }
const defaultSettings = { mcpServers: {} }

describe("webviewMessageHandler openProjectMcpSettings persistence", () => {
	let workspace: string
	let rooDir: string
	let mcpPath: string
	let provider: ClineProvider

	const makeProvider = (cwd: string): ClineProvider =>
		({
			getCurrentTask: vi.fn(() => undefined),
			cwd,
			log: vi.fn(),
			postMessageToWebview: vi.fn(),
			contextProxy: { getValue: vi.fn(), setValue: vi.fn(async () => {}) },
		}) as unknown as ClineProvider

	const readMcpJson = async (): Promise<unknown> => JSON.parse(await nodeFs.readFile(mcpPath, "utf8"))

	// An orphaned backup uses the writer's own naming pattern, so recovery
	// treats it as committed content from an interrupted write.
	const writeOrphanedBackup = async (content: unknown): Promise<void> => {
		await nodeFs.writeFile(nodePath.join(rooDir, ".mcp.json.bak_1700000000000_ab12cd.tmp"), JSON.stringify(content))
	}

	beforeEach(async () => {
		workspace = await nodeFs.mkdtemp(nodePath.join(os.tmpdir(), "zoo-2175-mcp-"))
		rooDir = nodePath.join(workspace, ".roo")
		mcpPath = nodePath.join(rooDir, "mcp.json")
		await nodeFs.mkdir(rooDir, { recursive: true })
		provider = makeProvider(workspace)
		;(vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ uri: { fsPath: workspace } }]
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		await nodeFs.rm(workspace, { recursive: true, force: true })
	})

	it("creates default settings when the file is genuinely missing", async () => {
		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(await readMcpJson()).toStrictEqual(defaultSettings)
	})

	it("preserves settings restored from an orphaned backup", async () => {
		// Canonical absent, backup present: the writer's recovery pass restores
		// the committed content before the default-write decision runs.
		await writeOrphanedBackup(recoveredSettings)

		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(await readMcpJson()).toStrictEqual(recoveredSettings)
	})

	it("preserves settings a peer creates after the existence check", async () => {
		// The peer (McpHub or the user's editor) commits between the handler's
		// existence check and the writer's locked read.
		const fsModule = await import("../../../utils/fs")
		vi.spyOn(fsModule, "fileExistsAtPath").mockImplementationOnce(async () => {
			await nodeFs.writeFile(mcpPath, JSON.stringify(peerSettings))
			return false
		})

		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(await readMcpJson()).toStrictEqual(peerSettings)
	})

	it("keeps existing settings untouched", async () => {
		await nodeFs.writeFile(mcpPath, JSON.stringify(recoveredSettings))
		const safeWriteModule = await import("../../../utils/safeWriteJson")
		const writeSpy = vi.spyOn(safeWriteModule, "safeWriteJson")

		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(writeSpy).not.toHaveBeenCalled()
		expect(await readMcpJson()).toStrictEqual(recoveredSettings)
	})

	it("reports a failed recovery and keeps the backups", async () => {
		// Two backups with an equal mtime carry no recency signal, so recovery
		// refuses to pick one and the write must abort fail-closed.
		const stale = new Date("2026-01-01T00:00:00.000Z")
		const first = nodePath.join(rooDir, ".mcp.json.bak_1700000000000_first1.tmp")
		const second = nodePath.join(rooDir, ".mcp.json.bak_1700000000000_second.tmp")
		await nodeFs.writeFile(first, JSON.stringify(recoveredSettings))
		await nodeFs.writeFile(second, JSON.stringify(peerSettings))
		await nodeFs.utimes(first, stale, stale)
		await nodeFs.utimes(second, stale, stale)

		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(vscode.window.showErrorMessage).toHaveBeenCalledWith("mcp:errors.create_json")
		expect(await nodeFs.readFile(first, "utf8")).toStrictEqual(JSON.stringify(recoveredSettings))
		expect(await nodeFs.readFile(second, "utf8")).toStrictEqual(JSON.stringify(peerSettings))
		await expect(nodeFs.access(mcpPath)).rejects.toThrow()
	})

	// The matrix pins one invariant sentence: after the handler runs, the
	// canonical file holds the locked-view content. The dedicated unit tests
	// above are the red witnesses; these rows pin the kept behavior too.
	it.each([
		{ name: "missing file with no backup", seed: "missing" },
		{ name: "missing file with an orphaned backup", seed: "backup" },
		{ name: "existing settings", seed: "existing" },
	])("keeps the locked-view content at the canonical path: $name", async ({ seed }) => {
		const lockedView =
			seed === "backup" ? recoveredSettings : seed === "existing" ? recoveredSettings : defaultSettings
		if (seed === "backup") {
			await writeOrphanedBackup(recoveredSettings)
		}
		if (seed === "existing") {
			await nodeFs.writeFile(mcpPath, JSON.stringify(recoveredSettings))
		}

		await webviewMessageHandler(provider, { type: "openProjectMcpSettings" })

		expect(await readMcpJson()).toStrictEqual(lockedView)
	})
})
