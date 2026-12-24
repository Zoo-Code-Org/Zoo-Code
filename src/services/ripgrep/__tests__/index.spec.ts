// npx vitest run src/services/ripgrep/__tests__/index.spec.ts

import path from "path"
import fs from "fs/promises"
import os from "os"
import * as childProcess from "child_process"
import { EventEmitter } from "events"
import { Readable } from "stream"
import * as vscode from "vscode"
import { vi, describe, it, expect, beforeEach } from "vitest"

import { truncateLine, getBinPath, regexSearchFiles } from "../index"
import { fileExistsAtPath } from "../../../utils/fs"
import { createRooIgnoreControllerForTest } from "../../../test-utils/ignore"

vi.mock("child_process", () => ({ spawn: vi.fn() }))

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn(),
}))
vi.mock("vscode", () => ({ env: { appRoot: "/fake/vscode/appRoot" } }))
vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("child_process")>()),
	spawn: vi.fn(),
}))

const mockFileExists = vi.mocked(fileExistsAtPath)

describe("Ripgrep line truncation", () => {
	// The default MAX_LINE_LENGTH is 500 in the implementation
	const MAX_LINE_LENGTH = 500

	it("should truncate lines longer than MAX_LINE_LENGTH", () => {
		const longLine = "a".repeat(600) // Line longer than MAX_LINE_LENGTH
		const truncated = truncateLine(longLine)

		expect(truncated).toContain("[truncated...]")
		expect(truncated.length).toBeLessThan(longLine.length)
		expect(truncated.length).toEqual(MAX_LINE_LENGTH + " [truncated...]".length)
	})

	it("should not truncate lines shorter than MAX_LINE_LENGTH", () => {
		const shortLine = "Short line of text"
		const truncated = truncateLine(shortLine)

		expect(truncated).toEqual(shortLine)
		expect(truncated).not.toContain("[truncated...]")
	})

	it("should correctly truncate a line at exactly MAX_LINE_LENGTH characters", () => {
		const exactLine = "a".repeat(MAX_LINE_LENGTH)
		const exactPlusOne = exactLine + "x"

		// Should not truncate when exactly MAX_LINE_LENGTH
		expect(truncateLine(exactLine)).toEqual(exactLine)

		// Should truncate when exceeding MAX_LINE_LENGTH by even 1 character
		expect(truncateLine(exactPlusOne)).toContain("[truncated...]")
	})

	it("should handle empty lines without errors", () => {
		expect(truncateLine("")).toEqual("")
	})

	it("should allow custom maximum length", () => {
		const customLength = 100
		const line = "a".repeat(customLength + 50)

		const truncated = truncateLine(line, customLength)

		expect(truncated.length).toEqual(customLength + " [truncated...]".length)
		expect(truncated).toContain("[truncated...]")
	})
})

describe("getBinPath", () => {
	const appRoot = "/fake/vscode/appRoot"
	const binName = process.platform.startsWith("win") ? "rg.exe" : "rg"
	const platformDir = `${process.platform}-${process.arch}`

	beforeEach(() => {
		mockFileExists.mockReset()
		mockFileExists.mockResolvedValue(false)
	})

	it("resolves ripgrep from the classic @vscode/ripgrep layout", async () => {
		const rg = path.join(appRoot, "node_modules/@vscode/ripgrep/bin", binName)
		mockFileExists.mockImplementation(async (p: string) => p === rg)

		expect(await getBinPath(appRoot)).toBe(rg)
	})

	it("resolves ripgrep from the @vscode/ripgrep-universal layout (VS Code Insiders)", async () => {
		const rg = path.join(appRoot, "node_modules/@vscode/ripgrep-universal/bin", platformDir, binName)
		mockFileExists.mockImplementation(async (p: string) => p === rg)

		expect(await getBinPath(appRoot)).toBe(rg)
	})

	it("resolves ripgrep from the unpacked `@vscode/ripgrep-universal` layout", async () => {
		const rg = path.join(appRoot, "node_modules.asar.unpacked/@vscode/ripgrep-universal/bin", platformDir, binName)
		mockFileExists.mockImplementation(async (p: string) => p === rg)

		expect(await getBinPath(appRoot)).toBe(rg)
	})

	it("returns undefined when ripgrep cannot be found", async () => {
		mockFileExists.mockResolvedValue(false)

		expect(await getBinPath(appRoot)).toBeUndefined()
	})

	// Regression test for https://github.com/Zoo-Code-Org/Zoo-Code/issues/1024
	// VS Code 1.130+ ships @vscode/ripgrep >=1.18, where the binary lives in a
	// platform-specific optional package (e.g. @vscode/ripgrep-win32-x64).
	// None of the previous candidate paths matched this layout.
	it("resolves ripgrep from the @vscode/ripgrep >=1.18 platform-package layout", async () => {
		const arch = process.env.npm_config_arch || process.arch
		const rg = path.join(appRoot, `node_modules/@vscode/ripgrep-${process.platform}-${arch}/bin`, binName)
		mockFileExists.mockImplementation(async (p: string) => p === rg)

		expect(await getBinPath(appRoot)).toBe(rg)
	})

	it("resolves ripgrep from the unpacked @vscode/ripgrep >=1.18 platform-package layout", async () => {
		const arch = process.env.npm_config_arch || process.arch
		const rg = path.join(
			appRoot,
			`node_modules.asar.unpacked/@vscode/ripgrep-${process.platform}-${arch}/bin`,
			binName,
		)
		mockFileExists.mockImplementation(async (p: string) => p === rg)

		expect(await getBinPath(appRoot)).toBe(rg)
	})

	it("respects npm_config_arch when selecting the platform package", async () => {
		const overrideArch = "x64"
		const original = process.env.npm_config_arch
		process.env.npm_config_arch = overrideArch
		try {
			const rg = path.join(
				appRoot,
				`node_modules/@vscode/ripgrep-${process.platform}-${overrideArch}/bin`,
				binName,
			)
			mockFileExists.mockImplementation(async (p: string) => p === rg)

			expect(await getBinPath(appRoot)).toBe(rg)
		} finally {
			if (original === undefined) {
				delete process.env.npm_config_arch
			} else {
				process.env.npm_config_arch = original
			}
		}
	})
})

describe("linked search results", () => {
	it.each(["linked/", "other/"])("applies the requested alias rule %s", async (rule) => {
		const temp = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-search-alias-"))
		const root = path.join(temp, "workspace")
		const target = path.join(temp, "outside")
		await fs.mkdir(root)
		await fs.mkdir(target)
		await fs.writeFile(path.join(root, ".rooignore"), rule)
		await fs.writeFile(path.join(target, "notes.txt"), "private note")
		await fs.symlink(target, path.join(root, "linked"), "junction")
		const controller = createRooIgnoreControllerForTest(root, rule)
		const originalAppRoot = Object.getOwnPropertyDescriptor(vscode.env, "appRoot")
		try {
			Object.defineProperty(vscode.env, "appRoot", { configurable: true, value: temp })
			mockFileExists.mockResolvedValue(true)
			const file = path.join(target, "notes.txt")
			const events = [
				{ type: "begin", data: { path: { text: file } } },
				{ type: "match", data: { line_number: 1, lines: { text: "private note\n" }, absolute_offset: 0 } },
				{ type: "end", data: {} },
			]
			// The process double supplies only the streams and error event used by execRipgrep.
			vi.mocked(childProcess.spawn).mockReturnValue({
				stdout: Readable.from([events.map((event) => JSON.stringify(event)).join("\n")]),
				stderr: Readable.from([]),
				on: vi.fn(),
				kill: vi.fn(),
			} as unknown as ReturnType<typeof childProcess.spawn>)

			const result = await regexSearchFiles(
				root,
				target,
				"private",
				undefined,
				controller,
				path.join(root, "linked"),
			)
			expect(result.includes("private note")).toBe(rule !== "linked/")
			if (rule !== "linked/") expect(result).toContain("# linked/notes.txt")
			expect(vi.mocked(childProcess.spawn).mock.calls[0][1]).toContain("--no-follow")
		} finally {
			if (originalAppRoot) Object.defineProperty(vscode.env, "appRoot", originalAppRoot)
			else Reflect.deleteProperty(vscode.env, "appRoot")
			await fs.rm(temp, { recursive: true, force: true })
		}
	})
})

describe("regexSearchFiles traversal", () => {
	it("passes the no-follow flag for a search root", async () => {
		const appRoot = "/fake/vscode/appRoot"
		mockFileExists.mockResolvedValue(true)
		const proc = new EventEmitter()
		Object.assign(proc, { stdout: Readable.from([]), stderr: Readable.from([]), kill: vi.fn() })
		// The double supplies the child-process streams and events used by execRipgrep.
		const spawn = vi.mocked(childProcess.spawn)
		spawn.mockReturnValue(proc as unknown as childProcess.ChildProcess)
		await regexSearchFiles(appRoot, "/fake/project", "needle")
		expect(spawn).toHaveBeenCalledOnce()
		expect(spawn.mock.calls[0][1]).toContain("--no-follow")
	})
})
