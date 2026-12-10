import fs from "fs"
import os from "os"
import path from "path"
import { EventEmitter } from "events"

import { openRouterDefaultModelId, providerIdentifiers } from "@roo-code/types"

import { readWorkspaceTaskSessions } from "@/lib/task-history/index.js"

import { listModes, listModels, listSessions, parseFormat } from "../list.js"

const extensionHostMock = vi.hoisted(() => {
	// The modes a real extension host reports for `requestModes`: an ephemeral
	// host gets a fresh temp globalStorage, so the CustomModesManager reads no
	// custom modes there; a persistent host reads the user's modes file.
	const builtInModes = [
		{ slug: "architect", name: "Architect" },
		{ slug: "code", name: "Code" },
		{ slug: "ask", name: "Ask" },
		{ slug: "debug", name: "Debug" },
		{ slug: "orchestrator", name: "Orchestrator" },
	]
	const customModes = [{ slug: "reviewer", name: "Reviewer" }]
	const modesForStorage = (ephemeral: boolean) => (ephemeral ? builtInModes : [...builtInModes, ...customModes])

	return {
		activate: vi.fn(async () => undefined),
		dispose: vi.fn(async () => undefined),
		options: [] as unknown[],
		responses: [] as unknown[],
		sendToExtension: vi.fn(),
		modesFromStorage: false,
		modesForStorage,
		customModes,
		// Pending-response control: when held, responses are queued instead of
		// emitted, so a test can inspect behavior before the call completes.
		holdResponses: false,
		heldResponses: [] as unknown[],
		instance: null as EventEmitter | null,
		releaseHeldResponses(): void {
			const host = this.instance
			if (!host) {
				return
			}

			for (const response of this.heldResponses.splice(0)) {
				host.emit("extensionWebviewMessage", response)
			}
		},
	}
})

vi.mock("@/agent/index.js", () => ({
	ExtensionHost: class extends EventEmitter {
		client = {
			isInitialized: () => true,
			on: vi.fn(() => () => undefined),
		}

		capturedOptions: unknown

		constructor(options: unknown) {
			super()
			this.capturedOptions = options
			extensionHostMock.options.push(options)
			extensionHostMock.instance = this
		}

		activate = extensionHostMock.activate
		dispose = extensionHostMock.dispose

		sendToExtension(message: unknown): void {
			extensionHostMock.sendToExtension(message)

			if (extensionHostMock.modesFromStorage && (message as { type?: string }).type === "requestModes") {
				const ephemeral = (this.capturedOptions as { ephemeral?: boolean } | undefined)?.ephemeral !== false
				this.emit("extensionWebviewMessage", {
					type: "modes",
					modes: extensionHostMock.modesForStorage(ephemeral),
				})
				return
			}

			if (extensionHostMock.holdResponses) {
				extensionHostMock.heldResponses.push(...extensionHostMock.responses)
				return
			}

			for (const response of extensionHostMock.responses) {
				this.emit("extensionWebviewMessage", response)
			}
		}
	},
}))

vi.mock("@/lib/task-history/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/task-history/index.js")>()
	return {
		...actual,
		readWorkspaceTaskSessions: vi.fn(),
	}
})

describe("parseFormat", () => {
	it("defaults to json when undefined", () => {
		expect(parseFormat(undefined)).toBe("json")
	})

	it("returns json for 'json'", () => {
		expect(parseFormat("json")).toBe("json")
	})

	it("returns text for 'text'", () => {
		expect(parseFormat("text")).toBe("text")
	})

	it("is case-insensitive", () => {
		expect(parseFormat("JSON")).toBe("json")
		expect(parseFormat("Text")).toBe("text")
		expect(parseFormat("TEXT")).toBe("text")
	})

	it("throws on invalid format", () => {
		expect(() => parseFormat("xml")).toThrow('Invalid format: xml. Must be "json" or "text".')
	})

	it("throws on empty string", () => {
		expect(() => parseFormat("")).toThrow("Invalid format")
	})
})

describe("listModels", () => {
	let tempDir: string
	let workspacePath: string
	let extensionPath: string

	beforeEach(() => {
		vi.clearAllMocks()
		extensionHostMock.options.length = 0
		extensionHostMock.responses.length = 0
		extensionHostMock.holdResponses = false
		extensionHostMock.heldResponses.length = 0

		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roo-list-test-"))
		workspacePath = path.join(tempDir, "workspace")
		extensionPath = path.join(tempDir, "extension")
		fs.mkdirSync(workspacePath)
		fs.mkdirSync(extensionPath)
		fs.writeFileSync(path.join(extensionPath, "extension.js"), "")
	})

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		await fn()
		return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
	}

	it("creates a host with resolved paths and returns OpenRouter models", async () => {
		const models = { "openai/gpt-4.1": { contextWindow: 128000, supportsPromptCache: false } }
		extensionHostMock.responses.push(
			{ type: "unrelatedMessage" },
			{ type: "routerModels", routerModels: { [providerIdentifiers.openrouter]: models } },
		)

		const output = await captureStdout(() =>
			listModels({
				format: "json",
				workspace: path.relative(process.cwd(), workspacePath),
				extension: path.relative(process.cwd(), extensionPath),
				apiKey: "test-api-key",
				debug: true,
			}),
		)

		expect(extensionHostMock.options).toEqual([
			expect.objectContaining({
				mode: "code",
				provider: providerIdentifiers.openrouter,
				model: openRouterDefaultModelId,
				apiKey: "test-api-key",
				workspacePath,
				extensionPath,
				nonInteractive: true,
				ephemeral: true,
				debug: true,
				exitOnComplete: true,
				exitOnError: false,
				disableOutput: true,
			}),
		])
		expect(extensionHostMock.activate).toHaveBeenCalledOnce()
		expect(extensionHostMock.sendToExtension).toHaveBeenCalledWith({
			type: "requestRouterModels",
			values: { provider: providerIdentifiers.openrouter },
		})
		expect(extensionHostMock.dispose).toHaveBeenCalledOnce()
		expect(JSON.parse(output)).toEqual({ models })
	})

	it.each([
		["a malformed routerModels value", null],
		["a malformed OpenRouter value", { [providerIdentifiers.openrouter]: "invalid" }],
	])("returns an empty model record for %s", async (_description, routerModels) => {
		extensionHostMock.responses.push({ type: "routerModels", routerModels })

		const output = await captureStdout(() =>
			listModels({ format: "json", workspace: workspacePath, extension: extensionPath }),
		)

		expect(JSON.parse(output)).toEqual({ models: {} })
	})
})

describe("listModes", () => {
	let tempDir: string
	let workspacePath: string
	let extensionPath: string

	beforeEach(() => {
		vi.clearAllMocks()
		extensionHostMock.options.length = 0
		extensionHostMock.responses.length = 0
		extensionHostMock.holdResponses = false
		extensionHostMock.heldResponses.length = 0
		extensionHostMock.modesFromStorage = true

		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "roo-list-modes-test-"))
		workspacePath = path.join(tempDir, "workspace")
		extensionPath = path.join(tempDir, "extension")
		fs.mkdirSync(workspacePath)
		fs.mkdirSync(extensionPath)
		fs.writeFileSync(path.join(extensionPath, "extension.js"), "")
	})

	afterEach(() => {
		extensionHostMock.modesFromStorage = false
		extensionHostMock.holdResponses = false
		extensionHostMock.heldResponses.length = 0
		fs.rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)

		try {
			await fn()
			return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
		} finally {
			stdoutSpy.mockRestore()
		}
	}

	it("binds the host to persistent storage and lists loaded custom modes", async () => {
		const output = await captureStdout(() =>
			listModes({ format: "json", workspace: workspacePath, extension: extensionPath }),
		)

		expect(extensionHostMock.options).toEqual([
			expect.objectContaining({
				mode: "code",
				workspacePath,
				extensionPath,
				ephemeral: false,
				disableOutput: true,
			}),
		])
		expect(extensionHostMock.sendToExtension).toHaveBeenCalledWith({ type: "requestModes" })
		expect(extensionHostMock.dispose).toHaveBeenCalledOnce()

		const listing = JSON.parse(output)
		const slugs = listing.modes.map((mode: { slug: string }) => mode.slug)
		expect(slugs).toContain("reviewer")
		expect(slugs).toEqual(expect.arrayContaining(["code", "architect", "ask", "debug", "orchestrator"]))
	})

	it("lists modes as tab-delimited text with the custom mode included", async () => {
		const output = await captureStdout(() =>
			listModes({ format: "text", workspace: workspacePath, extension: extensionPath }),
		)

		const lines = output.trim().split("\n")
		expect(lines).toEqual(
			extensionHostMock
				.modesForStorage(false)
				.map((mode: { slug: string; name: string }) => `${mode.slug}\t${mode.name}`),
		)
	})

	it("prints nothing and keeps the host active while the modes response is pending", async () => {
		extensionHostMock.modesFromStorage = false
		extensionHostMock.holdResponses = true
		extensionHostMock.responses.push({ type: "modes", modes: extensionHostMock.modesForStorage(false) })

		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
		let listing: Promise<void> | undefined

		try {
			listing = listModes({ format: "json", workspace: workspacePath, extension: extensionPath })

			await vi.waitFor(() => {
				expect(extensionHostMock.sendToExtension).toHaveBeenCalledWith({ type: "requestModes" })
			})

			// The response is still pending: no output exists yet and the host
			// must stay active.
			expect(stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe("")
			expect(extensionHostMock.dispose).not.toHaveBeenCalled()

			extensionHostMock.releaseHeldResponses()
			await listing

			const output = stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
			expect(JSON.parse(output)).toEqual({ modes: extensionHostMock.modesForStorage(false) })
			expect(extensionHostMock.dispose).toHaveBeenCalledOnce()
		} finally {
			// Cleanup runs even when an assertion above failed: release the
			// queued response and settle the listing, so no request timer or
			// signal handler outlives the test.
			if (listing) {
				extensionHostMock.releaseHeldResponses()
				await listing.catch(() => undefined)
			}

			stdoutSpy.mockRestore()
		}
	})

	it("keeps the listing read-only for the user's saved settings", async () => {
		// Saved state before the listing: mode "reviewer" with auto-approval
		// off. A persisting host overwrites both at startup; the write the
		// extension's settings handler saves key by key is an updateSettings
		// message, so the listing host must send none.
		const output = await captureStdout(() =>
			listModes({ format: "json", workspace: workspacePath, extension: extensionPath }),
		)

		const settingsWrites = extensionHostMock.sendToExtension.mock.calls.filter(
			([message]) => (message as { type?: string })?.type === "updateSettings",
		)
		expect(settingsWrites).toEqual([])

		// The listing still reads custom modes from persistent storage.
		const slugs = (JSON.parse(output) as { modes: { slug: string }[] }).modes.map((mode) => mode.slug)
		expect(slugs).toContain("reviewer")

		// The read-only wiring: the host is bound to persistent storage but
		// must not persist settings. The write mechanism itself is pinned by
		// the ExtensionHost markWebviewReady unit tests.
		expect(extensionHostMock.options).toEqual([
			expect.objectContaining({ ephemeral: false, persistSettings: false }),
		])
	})
})

describe("listSessions", () => {
	const workspacePath = process.cwd()

	beforeEach(() => {
		vi.clearAllMocks()
	})

	const captureStdout = async (fn: () => Promise<void>): Promise<string> => {
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)

		try {
			await fn()
			return stdoutSpy.mock.calls.map(([chunk]) => String(chunk)).join("")
		} finally {
			stdoutSpy.mockRestore()
		}
	}

	it("uses the CLI runtime storage path and prints JSON output", async () => {
		vi.mocked(readWorkspaceTaskSessions).mockResolvedValue([
			{ id: "s1", task: "Task 1", ts: 1_700_000_000_000, mode: "code" },
		])

		const output = await captureStdout(() => listSessions({ format: "json", workspace: workspacePath }))

		expect(readWorkspaceTaskSessions).toHaveBeenCalledWith(workspacePath)
		expect(JSON.parse(output)).toEqual({
			workspace: workspacePath,
			sessions: [{ id: "s1", task: "Task 1", ts: 1_700_000_000_000, mode: "code" }],
		})
	})

	it("prints tab-delimited text output with ISO timestamps and formatted titles", async () => {
		vi.mocked(readWorkspaceTaskSessions).mockResolvedValue([
			{ id: "s1", task: "Task 1", ts: Date.UTC(2024, 0, 1, 0, 0, 0) },
			{ id: "s2", task: "   ", ts: Date.UTC(2024, 0, 1, 1, 0, 0) },
		])

		const output = await captureStdout(() => listSessions({ format: "text", workspace: workspacePath }))
		const lines = output.trim().split("\n")

		expect(lines).toEqual(["s1\t2024-01-01T00:00:00.000Z\tTask 1", "s2\t2024-01-01T01:00:00.000Z\t(untitled)"])
	})
})
