// npx vitest run src/services/ripgrep/__tests__/index.spec.ts

import path from "path"
import { EventEmitter } from "events"
import { Readable } from "stream"
import type { ChildProcess } from "child_process"
import * as childProcess from "child_process"
import { vi, describe, it, expect, beforeEach } from "vitest"
import * as vscode from "vscode"

import { truncateLine, getBinPath, regexSearchFiles } from "../index"
import { fileExistsAtPath } from "../../../utils/fs"

vi.mock("../../../utils/fs", () => ({
	fileExistsAtPath: vi.fn(),
}))

vi.mock("child_process", () => ({
	spawn: vi.fn(),
}))

const mockFileExists = vi.mocked(fileExistsAtPath)
const mockSpawn = vi.mocked(childProcess.spawn)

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

const MOCK_APP_ROOT = "/fake/vscode/appRoot"
const RG_BIN = path.join(
	MOCK_APP_ROOT,
	"node_modules/@vscode/ripgrep/bin",
	process.platform.startsWith("win") ? "rg.exe" : "rg",
)

// rg --json emits one JSON object per line. Build match lines with
// JSON.stringify so line text is escaped exactly as rg would emit it.
function rgMatchLine(file: string, lineNo: number, text: string): string {
	return JSON.stringify({
		type: "match",
		data: {
			path: { text: file },
			line_number: lineNo,
			absolute_offset: lineNo * 11,
			lines: { text },
		},
	})
}

const rgJsonCodeOnly = [
	`{"type":"begin","data":{"path":{"text":"/tmp/proj/keep.ts"}}}`,
	rgMatchLine("/tmp/proj/keep.ts", 2, "needle in code file\n"),
	`{"type":"end","data":{"path":{"text":"/tmp/proj/keep.ts"}}}`,
]

const rgJsonWithJsonl = [
	`{"type":"begin","data":{"path":{"text":"/tmp/proj/data.jsonl"}}}`,
	rgMatchLine("/tmp/proj/data.jsonl", 1, '{"row":1,"msg":"needle in dataset"}\n'),
	`{"type":"end","data":{"path":{"text":"/tmp/proj/data.jsonl"}}}`,
	...rgJsonCodeOnly,
]

function rgProcessDouble(lines: string[]): ChildProcess {
	const proc = new EventEmitter()
	const double = Object.assign(proc, {
		// Real rg emits newline-terminated lines; without the terminator readline
		// would join every chunk into one unparseable line.
		stdout: Readable.from(lines.map((line) => line + "\n")),
		stderr: Readable.from([]),
		kill: vi.fn(() => true),
		killed: false,
		exitCode: null,
	})
	// Minimal double: execRipgrep reads stdout, stderr, kill() and on("error")
	// only. ChildProcess carries many more members the code never touches.
	return double as unknown as ChildProcess
}

function globArgsOf(args: readonly string[]): string[] {
	return args.flatMap((arg, i) => (arg === "--glob" && i + 1 < args.length ? [args[i + 1]] : []))
}

async function runSearch(filePattern?: string): Promise<{ bin: string; args: string[]; output: string }> {
	const lines = filePattern === "*.jsonl" ? rgJsonWithJsonl : rgJsonCodeOnly
	mockSpawn.mockReturnValueOnce(rgProcessDouble(lines))
	const output = await regexSearchFiles("/tmp/proj", "/tmp/proj", "needle", filePattern)
	const call = mockSpawn.mock.calls.at(-1)
	if (!call) {
		throw new Error("spawn was not called")
	}
	const [bin, args = []] = call
	return { bin, args: [...args], output }
}

// Invariant sentences live in docs/architecture/tla/ContentSearchExclusion.tla.
describe("regexSearchFiles default jsonl exclusion", () => {
	beforeEach(() => {
		mockSpawn.mockReset()
		mockFileExists.mockResolvedValue(true)
		// The shared vscode mock's env has no appRoot; point the bin probe at
		// it. appRoot is readonly in the real typings, so widen the mock.
		;(vscode.env as { appRoot?: string }).appRoot = MOCK_APP_ROOT
	})

	it("pins the full argv of a default search: one exclusion glob, no include glob", async () => {
		const { bin, args } = await runSearch()
		expect(bin).toBe(RG_BIN)
		expect(args).toStrictEqual([
			"--json",
			"-e",
			"needle",
			"--glob",
			"!*.jsonl",
			"--context",
			"1",
			"--no-messages",
			"/tmp/proj",
		])
	})

	it("keeps the opt-in argv unchanged: the explicit pattern is the only glob", async () => {
		const { args } = await runSearch("*.jsonl")
		expect(args).toStrictEqual([
			"--json",
			"-e",
			"needle",
			"--glob",
			"*.jsonl",
			"--context",
			"1",
			"--no-messages",
			"/tmp/proj",
		])
	})

	it.each([
		{ label: "a default search", filePattern: undefined, expectedGlobs: ["!*.jsonl"] },
		{ label: "the jsonl opt-in", filePattern: "*.jsonl", expectedGlobs: ["*.jsonl"] },
		{ label: "a code-file pattern", filePattern: "*.ts", expectedGlobs: ["*.ts"] },
		{ label: "an empty pattern", filePattern: "", expectedGlobs: ["!*.jsonl"] },
	])("sends exactly $expectedGlobs for $label", async ({ filePattern, expectedGlobs }) => {
		const { args } = await runSearch(filePattern)
		const globArgs = globArgsOf(args)
		// Exact-set equality is the absence contract: no extra glob of any
		// kind may ride along (toStrictEqual, repo test-style rule).
		expect(globArgs).toStrictEqual(expectedGlobs)
	})

	it("still formats code-file matches on a default search", async () => {
		const { output } = await runSearch()
		expect(output).toContain("# keep.ts")
		expect(output).toContain("needle in code file")
	})

	it("carries jsonl rows through the formatter when opted in", async () => {
		const { output } = await runSearch("*.jsonl")
		expect(output).toContain("# data.jsonl")
		expect(output).toContain("needle in dataset")
	})
})
