import { mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import delay from "delay"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import { safeWriteJson } from "../../../utils/safeWriteJson"
import { McpHub } from "../McpHub"

vi.mock("../../../utils/safeWriteJson", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/safeWriteJson")>()
	return { safeWriteJson: vi.fn(actual.safeWriteJson) }
})
vi.mock("delay", () => ({ default: vi.fn(async () => {}) }))
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: () => ({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		}),
		onDidSaveTextDocument: () => ({ dispose: vi.fn() }),
		onDidChangeWorkspaceFolders: () => ({ dispose: vi.fn() }),
		workspaceFolders: [],
	},
	window: { showErrorMessage: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn() },
}))

/** Starts a real hub with one stdio server that exits at once, so no test needs a live server. */
async function startHub() {
	const directory = await mkdtemp(join(tmpdir(), "mcp-toggle-"))
	const settings = join(directory, "mcp_settings.json")
	const config = { command: process.execPath, args: ["-e", ""] }
	await writeFile(settings, JSON.stringify({ mcpServers: { local: { ...config, disabled: true } } }))
	// The extension double supplies settings, panel updates, and the extension version.
	const provider = {
		ensureSettingsDirectoryExists: async () => directory,
		postMessageToWebview: vi.fn(),
		getState: async () => ({ mcpEnabled: true }),
		context: { extension: { packageJSON: { version: "1" } } },
	} as unknown as ClineProvider
	const hub = new McpHub(provider)
	await hub.waitUntilReady()
	return {
		hub,
		saved: async () => JSON.parse(await readFile(settings, "utf8")).mcpServers,
		settings,
		close: async () => {
			await hub.dispose()
			await rm(directory, { recursive: true, force: true })
		},
	}
}

// Invariants: McpServerToggle.Consistent, DisabledStays, and NotStuck.
describe("MCP server toggle and restart", () => {
	let harness: Awaited<ReturnType<typeof startHub>>

	beforeEach(async () => {
		vi.mocked(safeWriteJson).mockClear()
		harness = await startHub()
	})

	afterEach(async () => {
		await harness.close()
	})

	const row = () => harness.hub.connections.find((connection) => connection.server.name === "local")!.server

	/** Puts a row in the "connecting" state, as during OAuth setup. */
	const setConnecting = async () => {
		await writeFile(harness.settings, JSON.stringify({ mcpServers: { local: { command: "x" } } }))
		row().disabled = false
		row().status = "connecting"
	}

	it("keeps the saved value after two failed disables", async () => {
		await setConnecting()
		vi.mocked(safeWriteJson).mockRejectedValue(new Error("disk full"))
		const results = await Promise.allSettled([
			harness.hub.toggleServerDisabled("local", true, "global"),
			harness.hub.toggleServerDisabled("local", true, "global"),
		])
		vi.mocked(safeWriteJson).mockReset()

		expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"])
		expect(row().disabled).not.toBe(true)
	})

	it("does not leave the row connecting after a failed disable", async () => {
		await setConnecting()
		vi.mocked(safeWriteJson).mockRejectedValueOnce(new Error("disk full"))

		await expect(harness.hub.toggleServerDisabled("local", true, "global")).rejects.toThrow("disk full")

		expect(row().status).toBe("disconnected")
		expect(row().error).toContain("disk full")
	})

	it("applies two toggles in the order of the requests", async () => {
		const write = vi.mocked(safeWriteJson).getMockImplementation()!
		vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 100))
			await write(...args)
		})
		await Promise.all([
			harness.hub.toggleServerDisabled("local", false, "global"),
			harness.hub.toggleServerDisabled("local", true, "global"),
		])

		expect((await harness.saved()).local.disabled).toBe(true)
		expect(harness.hub.connections).toHaveLength(1)
		expect(row()).toMatchObject({ disabled: true, status: "disconnected" })
	})

	it("keeps a server disabled when the disable arrives during the restart delay", async () => {
		await harness.hub.toggleServerDisabled("local", false, "global")
		vi.mocked(delay).mockImplementationOnce(async () => {
			await harness.hub.toggleServerDisabled("local", true, "global")
		})

		await harness.hub.restartConnection("local", "global")

		expect((await harness.saved()).local.disabled).toBe(true)
		expect(row()).toMatchObject({ disabled: true, status: "disconnected" })
	}, 15000)

	it("keeps a setting that another writer saved before the toggle write", async () => {
		const write = vi.mocked(safeWriteJson).getMockImplementation()!
		vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
			const current = await harness.saved()
			await writeFile(harness.settings, JSON.stringify({ mcpServers: { ...current, other: { command: "y" } } }))
			await write(...args)
		})

		await harness.hub.toggleServerDisabled("local", true, "global")

		expect(Object.keys(await harness.saved())).toEqual(["local", "other"])
	})

	it("does not add a server that the settings file no longer has", async () => {
		await writeFile(harness.settings, JSON.stringify({ mcpServers: {} }))

		await expect(harness.hub.toggleServerDisabled("local", true, "global")).rejects.toThrow("not found")

		expect(await harness.saved()).toEqual({})
	})
})
