import * as path from "path"

const { mockStat, mockLstat, mockReadFile, mockRealpath } = vi.hoisted(() => ({
	mockStat: vi.fn(),
	mockLstat: vi.fn(),
	mockReadFile: vi.fn(),
	mockRealpath: vi.fn(),
}))

vi.mock("fs/promises", () => ({
	default: {
		stat: mockStat,
		lstat: mockLstat,
		readFile: mockReadFile,
		realpath: mockRealpath,
		readdir: vi.fn().mockResolvedValue([]),
		readlink: vi.fn(),
	},
}))

const { mockGetAgentsDirectoriesForCwd } = vi.hoisted(() => ({
	mockGetAgentsDirectoriesForCwd: vi.fn(async (cwd: string) => [cwd, path.join(cwd, "child")]),
}))

vi.mock("../../../../services/roo-config", () => ({
	getRooDirectoriesForCwd: (cwd: string) => [path.join(cwd, ".roo")],
	getAllRooDirectoriesForCwd: async (cwd: string) => [path.join(cwd, ".roo")],
	getAgentsDirectoriesForCwd: mockGetAgentsDirectoriesForCwd,
	getGlobalHomeDirectory: () => "/mock/home",
}))

import { addCustomInstructions } from "../custom-instructions"

const homeDir = "/mock/home"
const workspace = "/mock/project"
const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" })
const fileStats = { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }

beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(mockStat).mockRejectedValue(missing)
	vi.mocked(mockLstat).mockRejectedValue(missing)
	vi.mocked(mockReadFile).mockRejectedValue(missing)
	vi.mocked(mockRealpath).mockRejectedValue(missing)
})

afterEach(() => {
	vi.restoreAllMocks()
})

function readByPath(contents: Record<string, string>) {
	vi.mocked(mockReadFile).mockImplementation(async (filePath: string) => {
		const content = contents[String(filePath)]
		if (content === undefined) {
			throw missing
		}
		return content
	})
}

describe("global AGENTS.md loading (issue #1179)", () => {
	it("loads the home AGENTS.md with the project AGENTS.md after it, once each", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(homeDir, "AGENTS.md")]: "global agent rules",
			[path.join(workspace, "AGENTS.md")]: "project agent rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: { todoListEnabled: true, useAgentRules: true, newTaskRequireTodos: false },
		})

		expect(result).toContain(`# Agent Rules Standard (AGENTS.md) from ${path.relative(workspace, homeDir)}:`)
		expect(result).toContain("global agent rules")
		expect(result).toContain("# Agent Rules Standard (AGENTS.md):")
		expect(result).toContain("project agent rules")
		expect(result.indexOf("global agent rules")).toBeLessThan(result.indexOf("project agent rules"))
		expect(result.split("global agent rules")).toHaveLength(2)
	})

	it("falls back per file: the home AGENT.md loads when the home AGENTS.md is absent", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(homeDir, "AGENT.md")]: "global singular rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: { todoListEnabled: true, useAgentRules: true, newTaskRequireTodos: false },
		})

		expect(result).toContain(`(AGENT.md) from ${path.relative(workspace, homeDir)}:`)
		expect(result).toContain("global singular rules")
		expect(result.split("global singular rules")).toHaveLength(2)
	})

	it("loads the file once when the workspace is the home directory", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(homeDir, "AGENTS.md")]: "home workspace rules",
		})

		const result = await addCustomInstructions("", "", homeDir, "code", {
			settings: { todoListEnabled: true, useAgentRules: true, newTaskRequireTodos: false },
		})

		expect(result).toContain("home workspace rules")
		expect(result.split("home workspace rules")).toHaveLength(2)
	})

	it("does not load the home AGENTS.md when agent rules are off", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(homeDir, "AGENTS.md")]: "global agent rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: { todoListEnabled: true, useAgentRules: false, newTaskRequireTodos: false },
		})

		expect(result).not.toContain("global agent rules")
	})

	it("loads the home files before subfolder files when subfolder rules are on", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		vi.mocked(mockReadFile).mockImplementation(async (filePath: string) => {
			const key = String(filePath)
			if (key.includes("AGENTS.local.md")) {
				return ""
			}
			if (key === path.join(homeDir, "AGENTS.md")) {
				return "global agent rules"
			}
			if (key === path.join(workspace, "AGENTS.md")) {
				return "project agent rules"
			}
			if (key === path.join(workspace, "child", "AGENTS.md")) {
				return "child agent rules"
			}
			throw missing
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: {
				todoListEnabled: true,
				useAgentRules: true,
				enableSubfolderRules: true,
				newTaskRequireTodos: false,
			},
		})

		expect(result).toContain("global agent rules")
		expect(result).toContain("project agent rules")
		expect(result).toContain("child agent rules")
		expect(result.indexOf("global agent rules")).toBeLessThan(result.indexOf("project agent rules"))
		expect(result.indexOf("project agent rules")).toBeLessThan(result.indexOf("child agent rules"))
	})

	it("loads the home file once when subfolder enumeration reaches the home directory", async () => {
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		vi.mocked(mockGetAgentsDirectoriesForCwd).mockResolvedValue([workspace, homeDir])
		readByPath({
			[path.join(homeDir, "AGENTS.md")]: "global agent rules",
			[path.join(workspace, "AGENTS.md")]: "project agent rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: {
				todoListEnabled: true,
				useAgentRules: true,
				enableSubfolderRules: true,
				newTaskRequireTodos: false,
			},
		})

		expect(result).toContain("global agent rules")
		expect(result).toContain("project agent rules")
		expect(result.split("global agent rules")).toHaveLength(2)
		expect(result.split("project agent rules")).toHaveLength(2)
	})

	it("applies the same gates to the home files as to project files", async () => {
		vi.mocked(mockLstat).mockImplementation(async (filePath: string) => {
			if (path.resolve(String(filePath)).startsWith(path.resolve(homeDir) + path.sep)) {
				throw Object.assign(new Error("EPERM"), { code: "EPERM" })
			}
			return fileStats as never
		})
		const failures: Array<{ sourcePath: string; code: string }> = []
		readByPath({
			[path.join(workspace, "AGENTS.md")]: "project agent rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: { todoListEnabled: true, useAgentRules: true, newTaskRequireTodos: false },
			failures,
		})

		const denied = path.join(homeDir, "AGENTS.md")
		expect(failures).toContainEqual({ sourcePath: denied, code: "EPERM" })
		expect(result).toContain("project agent rules")
		expect(result).not.toContain("# Agent Rules Standard (AGENTS.md) from")
	})

	it("loads once when the workspace reaches the home directory through a symlink", async () => {
		const alias = "/mock/home-alias"
		vi.mocked(mockRealpath).mockImplementation(async (dirPath: string) => {
			if (String(dirPath) === alias) {
				// fs.realpath returns the native form. path.resolve mirrors the
				// compare-side fallback on every platform, so the pair matches.
				return path.resolve(homeDir)
			}
			throw missing
		})
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(alias, "AGENTS.md")]: "home workspace rules",
			[path.join(homeDir, "AGENTS.md")]: "home workspace rules",
		})

		const result = await addCustomInstructions("", "", alias, "code", {
			settings: { todoListEnabled: true, useAgentRules: true, newTaskRequireTodos: false },
		})

		expect(mockRealpath).toHaveBeenCalledWith(alias)
		expect(result).toContain("home workspace rules")
		expect(result.split("home workspace rules")).toHaveLength(2)
	})

	it("skips a symlinked alias of the home directory in the subfolder list", async () => {
		const alias = "/mock/home-alias"
		vi.mocked(mockGetAgentsDirectoriesForCwd).mockResolvedValue([workspace, alias])
		vi.mocked(mockRealpath).mockImplementation(async (dirPath: string) => {
			if (String(dirPath) === alias) {
				// fs.realpath returns the native form. path.resolve mirrors the
				// compare-side fallback on every platform, so the pair matches.
				return path.resolve(homeDir)
			}
			throw missing
		})
		vi.mocked(mockLstat).mockResolvedValue(fileStats as never)
		readByPath({
			[path.join(alias, "AGENTS.md")]: "global agent rules",
			[path.join(homeDir, "AGENTS.md")]: "global agent rules",
			[path.join(workspace, "AGENTS.md")]: "project agent rules",
		})

		const result = await addCustomInstructions("", "", workspace, "code", {
			settings: {
				todoListEnabled: true,
				useAgentRules: true,
				enableSubfolderRules: true,
				newTaskRequireTodos: false,
			},
		})

		expect(mockRealpath).toHaveBeenCalledWith(alias)
		expect(result).toContain("global agent rules")
		expect(result.split("global agent rules")).toHaveLength(2)
		expect(result.split("project agent rules")).toHaveLength(2)
	})
})
