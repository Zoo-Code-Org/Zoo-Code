import { mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import delay from "delay"

import type { ClineProvider } from "../../../core/webview/ClineProvider"
import { safeWriteJson } from "../../../utils/safeWriteJson"
import { McpHub } from "../McpHub"

vi.mock("../../../utils/safeWriteJson", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../utils/safeWriteJson")>()
	return { ...actual, safeWriteJson: vi.fn(actual.safeWriteJson) }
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

// Invariants: McpSettingsWriters.KeepToggle, NoPhantom, CurrentTimeout, ObserveEdit.
describe("MCP settings writer properties", () => {
	it.each(["delete", "tool"])("keeps a toggle that commits before the %s writer lock", async (writer) => {
		const harness = await startHub()
		try {
			const before = await harness.saved()
			before.local.disabled = false
			before.local.customField = "keep"
			before.sibling = { command: "node", disabled: true }
			await writeFile(harness.settings, JSON.stringify({ mcpServers: before }))
			await harness.hub.updateServerConnections(before, "global")
			const write = vi.mocked(safeWriteJson).getMockImplementation()!
			vi.mocked(safeWriteJson).mockImplementationOnce(async (...args) => {
				const latest = await harness.saved()
				latest.local.disabled = true
				await writeFile(harness.settings, JSON.stringify({ mcpServers: latest }))
				await write(...args)
			})
			if (writer === "delete") await harness.hub.deleteServer("sibling", "global")
			else await harness.hub.toggleToolAlwaysAllow("local", "global", "example", true)
			expect((await harness.saved()).local).toMatchObject({ disabled: true, customField: "keep" })
		} finally {
			await harness.close()
		}
	})

	it.each([true, false])("does not create a missing server for tool add=%s", async (add) => {
		const harness = await startHub()
		try {
			await writeFile(harness.settings, JSON.stringify({ mcpServers: {} }))
			await expect(harness.hub.toggleToolAlwaysAllow("local", "global", "example", add)).rejects.toThrow(
				"not found in config",
			)
			expect(await harness.saved()).toEqual({})
		} finally {
			await harness.close()
		}
	})

	it.each([30, 120])("updates the runtime timeout to %s", async (timeout) => {
		const harness = await startHub()
		try {
			await harness.hub.updateServerTimeout("local", timeout, "global")
			expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(timeout)
			expect((await harness.saved()).local.timeout).toBe(timeout)
		} finally {
			await harness.close()
		}
	})

	it.each(["alwaysAllow", "disabledTools"])("merges concurrent %s edits from the locked value", async (listName) => {
		const harness = await startHub()
		try {
			const edit = (tool: string) =>
				listName === "alwaysAllow"
					? harness.hub.toggleToolAlwaysAllow("local", "global", tool, true)
					: harness.hub.toggleToolEnabledForPrompt("local", "global", tool, false)
			await Promise.all([edit("first"), edit("second")])
			expect((await harness.saved()).local[listName]).toEqual(expect.arrayContaining(["first", "second"]))
			expect(JSON.parse(harness.hub.connections[0].server.config)[listName]).toEqual(
				expect.arrayContaining(["first", "second"]),
			)
		} finally {
			await harness.close()
		}
	})

	it("checks its own completed settings write without reconnecting", async () => {
		const harness = await startHub()
		try {
			await harness.hub.updateServerTimeout("local", 120, "global")
			const update = vi.spyOn(harness.hub, "updateServerConnections")
			await harness.hub["handleConfigFileChange"](harness.settings, "global")
			expect(update).toHaveBeenCalled()
			expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(120)
		} finally {
			await harness.close()
		}
	})

	// Invariants: AppliedEdit and RecreatedVisible. A local write must not hide disk content.
	it.each(["merged", "recreated", "read-error"])("applies an external edit after %s", async (event) => {
		const harness = await startHub()
		try {
			const config = await harness.saved()
			config.local.alwaysAllow = ["external"]
			config.sibling = { command: process.execPath, disabled: true }
			await writeFile(harness.settings, JSON.stringify({ custom: true, mcpServers: config }))
			await harness.hub.updateServerTimeout("local", 120, "global")
			const content = await readFile(harness.settings, "utf8")
			if (event !== "merged") {
				await rm(harness.settings)
				if (event === "read-error") await harness.hub["handleConfigFileChange"](harness.settings, "global")
				else await harness.hub.deleteConnection("local", "global")
				await writeFile(harness.settings, content)
			}
			await harness.hub["handleConfigFileChange"](harness.settings, "global")
			expect(harness.hub.connections.map((connection) => connection.server.name)).toEqual(
				expect.arrayContaining(["local", "sibling"]),
			)
			expect(
				JSON.parse(
					harness.hub.connections.find((connection) => connection.server.name === "local")!.server.config,
				),
			).toMatchObject({
				alwaysAllow: ["external"],
				timeout: 120,
			})
			expect(JSON.parse(await readFile(harness.settings, "utf8"))).toHaveProperty("custom", true)
		} finally {
			await harness.close()
		}
	})

	// Accepted contract: a same-source action waits until watcher connection setup finishes.
	it.each(["disable", "delete"])("waits for a slow sibling connection before %s", async (action) => {
		const harness = await startHub()
		let resume = () => {}
		const held = new Promise<void>((resolve) => {
			resume = resolve
		})
		let watching: Promise<void> | undefined
		let acting: Promise<void> | undefined
		try {
			const config = await harness.saved()
			config.local.disabled = false
			const row = harness.hub.connections[0].server
			row.disabled = false
			row.config = JSON.stringify(config.local)
			const connect = harness.hub["connectToServer"].bind(harness.hub)
			let started = false
			harness.hub["connectToServer"] = vi.fn<typeof connect>(async (name, ...args) => {
				if (name !== "slow") return connect(name, ...args)
				started = true
				await held
			})
			await writeFile(
				harness.settings,
				JSON.stringify({
					mcpServers: {
						slow: { command: process.execPath, args: ["-e", ""] },
						...config,
					},
				}),
			)
			watching = harness.hub["handleConfigFileChange"](harness.settings, "global")
			await vi.waitFor(() => expect(started).toBe(true))
			let completed = false
			acting = (
				action === "disable"
					? harness.hub.toggleServerDisabled("local", true, "global")
					: harness.hub.deleteServer("local", "global")
			).then(() => {
				completed = true
			})
			await new Promise((resolve) => setTimeout(resolve, 50))
			const completedWhileConnecting = completed
			resume()
			await Promise.all([watching, acting])
			expect(completedWhileConnecting).toBe(false)
			if (action === "disable") expect((await harness.saved()).local.disabled).toBe(true)
			else expect(await harness.saved()).not.toHaveProperty("local")
		} finally {
			resume()
			await Promise.allSettled([watching, acting])
			await harness.close()
		}
	})

	// Invariant: OrderedApply. A write waits for the older watcher apply to finish.
	it.each(["timeout", "delete"])("keeps a newer %s after an in-flight watcher apply", async (writer) => {
		const harness = await startHub()
		try {
			const original = harness.hub.updateServerConnections.bind(harness.hub)
			let release = () => {}
			const held = new Promise<void>((resolve) => {
				release = resolve
			})
			const apply = vi.spyOn(harness.hub, "updateServerConnections").mockImplementationOnce(async (...args) => {
				await held
				await original(...args)
			})
			const watching = harness.hub["handleConfigFileChange"](harness.settings, "global")
			await vi.waitFor(() => expect(apply).toHaveBeenCalled())
			let completed = false
			const operation =
				writer === "timeout"
					? harness.hub.updateServerTimeout("local", 120, "global")
					: harness.hub.deleteServer("local", "global")
			const writing = operation.then(() => {
				completed = true
			})
			await new Promise((resolve) => setTimeout(resolve, 50))
			const finishedBeforeApply = completed
			release()
			await Promise.all([watching, writing])
			expect(finishedBeforeApply).toBe(false)
			if (writer === "timeout") {
				expect(JSON.parse(harness.hub.connections[0].server.config).timeout).toBe(120)
				expect((await harness.saved()).local.timeout).toBe(120)
			} else {
				expect(harness.hub.connections).toHaveLength(0)
				expect(await harness.saved()).toEqual({})
			}
		} finally {
			await harness.close()
		}
	})

	it.each(["missing", "malformed"].flatMap((input) => ["update", "delete"].map((writer) => ({ input, writer }))))(
		"handles $input settings during $writer without changing the row",
		async ({ input, writer }) => {
			const harness = await startHub()
			try {
				const before = harness.hub.connections[0].server.config
				if (input === "missing") await rm(harness.settings)
				else await writeFile(harness.settings, "{")
				const operation =
					writer === "update"
						? harness.hub.updateServerTimeout("local", 120, "global")
						: harness.hub.deleteServer("local", "global")
				if (input === "missing" && writer === "delete") {
					await operation
					expect(await harness.saved()).toEqual({})
				} else await expect(operation).rejects.toThrow()
				expect(harness.hub.connections[0].server.config).toBe(before)
				if (input === "malformed") expect(await readFile(harness.settings, "utf8")).toBe("{")
			} finally {
				await harness.close()
			}
		},
	)

	it("does not rewrite settings when a server is already absent", async () => {
		const harness = await startHub()
		try {
			const content = '{ "custom": true, "mcpServers": {} }'
			await writeFile(harness.settings, content)
			await harness.hub.deleteServer("local", "global")
			expect(await readFile(harness.settings, "utf8")).toBe(content)
		} finally {
			await harness.close()
		}
	})

	it("processes an external edit immediately after a settings write", async () => {
		const harness = await startHub()
		try {
			await harness.hub.updateServerTimeout("local", 120, "global")
			const update = vi.spyOn(harness.hub, "updateServerConnections")
			const config = await harness.saved()
			config.local.timeout = 90
			await writeFile(harness.settings, JSON.stringify({ mcpServers: config }))
			harness.hub["debounceConfigChange"](harness.settings, "global")
			await vi.waitFor(
				() =>
					expect(update).toHaveBeenCalledWith(
						expect.objectContaining({ local: expect.objectContaining({ timeout: 90 }) }),
						"global",
					),
				{ timeout: 2000 },
			)
		} finally {
			await harness.close()
		}
	})
})

// McpConnectionOwnership keeps separate removal revisions for each name and source.
it.each(["local", "local:project", "local:global"])("keeps removal sources separate for %s", async (name) => {
	const harness = await startHub()
	try {
		await harness.hub.deleteConnection(name, "global")
		const globalRevision = harness.hub["connectionRemovals"].get(`${name}:global`)
		await harness.hub.deleteConnection(name, "project")
		expect(harness.hub["connectionRemovals"].get(`${name}:global`)).toBe(globalRevision)
		expect(harness.hub["connectionRemovals"].get(`${name}:project`)).toBe(1)
	} finally {
		await harness.close()
	}
})
