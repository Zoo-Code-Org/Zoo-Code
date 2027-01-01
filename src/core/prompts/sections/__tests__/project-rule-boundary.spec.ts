import fs from "fs/promises"
import os from "os"
import path from "path"

import { addCustomInstructions, loadRuleFiles } from "../custom-instructions"
import { readProjectRuleFile } from "../project-rule-files"

const source = vi.hoisted(() => ({ global: "" }))
vi.mock("../../../../services/roo-config", () => ({
	getGlobalRooDirectory: () => source.global,
	getRooDirectoriesForCwd: (cwd: string) => [source.global, path.join(cwd, ".roo")],
	getAllRooDirectoriesForCwd: async (cwd: string) => [
		source.global,
		path.join(cwd, ".roo"),
		path.join(cwd, "child", ".roo"),
	],
	getAgentsDirectoriesForCwd: async (cwd: string) => [cwd, path.join(cwd, "child")],
}))

let fixture: string
let workspace: string
let sibling: string

beforeEach(async () => {
	fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "project-rule-boundary-")))
	workspace = path.join(fixture, "workspace")
	sibling = path.join(fixture, "workspace-sibling")
	source.global = path.join(fixture, "global")
	await fs.mkdir(workspace)
	await fs.mkdir(sibling)
})

afterEach(async () => {
	vi.restoreAllMocks()
	await fs.rm(fixture, { recursive: true, force: true })
})

it("loads ordinary project rules and preserves separately configured global rules", async () => {
	const globalRules = path.join(source.global, "rules")
	const projectRules = path.join(workspace, ".roo", "rules")
	await fs.mkdir(globalRules, { recursive: true })
	await fs.mkdir(projectRules, { recursive: true })
	await fs.writeFile(path.join(globalRules, "global.md"), "global guidance")
	await fs.writeFile(path.join(projectRules, "local.md"), "project guidance")
	const prompt = await loadRuleFiles(workspace)
	expect(prompt).toContain("global guidance")
	expect(prompt).toContain("project guidance")
	expect(prompt.indexOf("global guidance")).toBeLessThan(prompt.indexOf("project guidance"))
})

it
	.skipIf(process.platform === "win32")
	.each([
		".roorules",
		".clinerules",
		".roorules-code",
		".clinerules-code",
		"AGENTS.md",
		"AGENT.md",
		"AGENTS.local.md",
		".roo/rules/rule.md",
		".roo/rules-code/rule.md",
		"child/.roo/rules/rule.md",
		"child/AGENTS.md",
	])("limits %s to the workspace and retains local links", async (rule) => {
	const entry = path.join(workspace, rule)
	const local = path.join(workspace, "internal.md")
	const outside = path.join(sibling, "external.md")
	await fs.mkdir(path.dirname(entry), { recursive: true })
	await fs.writeFile(local, "local fixture guidance")
	await fs.writeFile(outside, "external fixture guidance")
	const build = () =>
		addCustomInstructions("", "", workspace, "code", {
			settings: {
				useAgentRules: true,
				enableSubfolderRules: true,
				todoListEnabled: true,
				newTaskRequireTodos: false,
			},
		})
	await fs.symlink(outside, entry)
	expect(await build()).not.toContain("external fixture guidance")
	await fs.unlink(entry)
	await fs.symlink(local, entry)
	expect(await build()).toContain("local fixture guidance")
})

it.each([".roo", ".roo/rules", ".roo/rules/nested"])("limits directory links at %s", async (name) => {
	const entry = path.join(workspace, name)
	const outsideRule = path.join(sibling, name === ".roo" ? "rules/fixture.md" : "fixture.md")
	await fs.mkdir(path.dirname(entry), { recursive: true })
	await fs.mkdir(path.dirname(outsideRule), { recursive: true })
	await fs.writeFile(outsideRule, "external directory guidance")
	await fs.symlink(sibling, entry, "junction")
	expect(await loadRuleFiles(workspace)).not.toContain("external directory guidance")
})

it("does not treat a global config path inside the open workspace as separately trusted", async () => {
	source.global = path.join(workspace, ".roo")
	await fs.symlink(sibling, source.global, "junction")
	await fs.mkdir(path.join(sibling, "rules"))
	await fs.writeFile(path.join(sibling, "rules", "fixture.md"), "external directory guidance")
	expect(await loadRuleFiles(workspace)).not.toContain("external directory guidance")
})

it("rejects a different file handle before reading its content", async () => {
	const local = path.join(workspace, "rule.md")
	const outside = path.join(sibling, "fixture.md")
	await fs.writeFile(local, "local guidance")
	await fs.writeFile(outside, "external guidance")
	const nativeOpen = fs.open.bind(fs)
	const handles: Awaited<ReturnType<typeof fs.open>>[] = []
	let readCalls = 0
	vi.spyOn(fs, "open").mockImplementation(async () => {
		const opened = await nativeOpen(outside, "r")
		handles.push(opened)
		vi.spyOn(opened, "readFile").mockImplementation(async () => {
			readCalls++
			return ""
		})
		return opened
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(handles).not.toHaveLength(0)
	expect(readCalls).toBe(0)
	for (const opened of handles) expect(opened.fd).toBe(-1)
})

it.each(["AGENTS.md", ".roo/rules/rule.md"])(
	"verifies the opened %s file before adding it to the prompt",
	async (name) => {
		const local = path.join(workspace, name)
		const outside = path.join(sibling, "outside.md")
		await fs.mkdir(path.dirname(local), { recursive: true })
		await fs.writeFile(local, "inside guidance")
		await fs.writeFile(outside, "outside guidance")
		const nativeOpen = fs.open.bind(fs)
		const opened: Awaited<ReturnType<typeof fs.open>>[] = []
		vi.spyOn(fs, "open").mockImplementation(async () => {
			const handle = await nativeOpen(outside, "r")
			opened.push(handle)
			return handle
		})

		const prompt = await addCustomInstructions("", "", workspace, "code", {
			settings: {
				useAgentRules: true,
				enableSubfolderRules: false,
				todoListEnabled: true,
				newTaskRequireTodos: false,
			},
		})

		expect(opened.length).toBeGreaterThan(0)
		expect(prompt).not.toContain("inside guidance")
		expect(prompt).not.toContain("outside guidance")
		for (const handle of opened) expect(handle.fd).toBe(-1)
	},
)

it("accepts a Windows file when path and handle device numbers differ only above 32 bits", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("win32")
	const lstat = fs.lstat.bind(fs)
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === local && args[1]?.bigint) {
			Object.defineProperty(result, "dev", { value: BigInt(result.dev) + (1n << 32n) })
		}
		return result
	})
	expect(await readProjectRuleFile(workspace, local)).toBe("local guidance")
})

it.skipIf(process.platform !== "linux")("rejects a handle whose descriptor target leaves the workspace", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	const readlink = fs.readlink.bind(fs)
	vi.spyOn(fs, "readlink").mockImplementation(async (...args) =>
		String(args[0]).startsWith("/proc/self/fd/") ? path.join(sibling, "rule.md") : readlink(...args),
	)
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
})

it("retries a changed file entry after opening on non-Linux platforms", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
	const lstat = fs.lstat.bind(fs)
	let fileLookups = 0
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === local && ++fileLookups === 2 && args[1]?.bigint) {
			Object.defineProperty(result, "ino", { value: BigInt(result.ino) + 1n })
		}
		return result
	})
	expect(await readProjectRuleFile(workspace, local)).toBe("local guidance")
	expect(fileLookups).toBeGreaterThan(2)
})

it("rejects different Windows devices in the low 32 bits", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("win32")
	const lstat = fs.lstat.bind(fs)
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === local && args[1]?.bigint) {
			Object.defineProperty(result, "dev", { value: BigInt(result.dev) + 1n })
		}
		return result
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
})

it("rejects a parent whose identity keeps changing", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
	const lstat = fs.lstat.bind(fs)
	let parentLookups = 0
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === workspace && "ctimeNs" in result && ++parentLookups % 2 === 0) {
			Object.defineProperty(result, "ctimeNs", { value: BigInt(result.ctimeNs) + 1n })
		}
		return result
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(parentLookups).toBe(6)
})

it("rejects an intermediate rules directory whose identity keeps changing", async () => {
	const rulesDir = path.join(workspace, ".roo", "rules")
	const local = path.join(rulesDir, "rule.md")
	await fs.mkdir(rulesDir, { recursive: true })
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
	const lstat = fs.lstat.bind(fs)
	let parentLookups = 0
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === rulesDir && "ctimeNs" in result && ++parentLookups % 2 === 0) {
			Object.defineProperty(result, "ctimeNs", { value: BigInt(result.ctimeNs) + 1n })
		}
		return result
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(parentLookups).toBe(6)
})

it.skipIf(process.platform === "win32")("accepts rules from a linked workspace root", async () => {
	const linkedWorkspace = path.join(fixture, "linked-workspace")
	await fs.symlink(workspace, linkedWorkspace, "junction")
	await fs.writeFile(path.join(workspace, ".roorules"), "linked legacy guidance")
	await fs.writeFile(path.join(workspace, "AGENTS.md"), "linked agent guidance")
	await fs.mkdir(path.join(workspace, ".roo", "rules"), { recursive: true })
	await fs.writeFile(path.join(workspace, ".roo", "rules", "rule.md"), "linked folder guidance")

	const prompt = await addCustomInstructions("", "", linkedWorkspace, "code", {
		settings: {
			useAgentRules: true,
			enableSubfolderRules: true,
			todoListEnabled: true,
			newTaskRequireTodos: false,
		},
	})
	expect(prompt).toContain("linked agent guidance")
	expect(prompt).toContain("linked folder guidance")
	await fs.rm(path.join(workspace, ".roo", "rules"), { recursive: true })
	expect(await loadRuleFiles(linkedWorkspace)).toContain("linked legacy guidance")
})

it("rejects a second path lookup that leaves the workspace", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
	const realpath = fs.realpath.bind(fs)
	let fileLookups = 0
	vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
		if (args[0] === local && ++fileLookups === 2) return path.join(sibling, "external.md")
		return realpath(...args)
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(fileLookups).toBe(2)
})

it("rejects a file whose change time keeps changing", async () => {
	const local = path.join(workspace, "rule.md")
	await fs.writeFile(local, "local guidance")
	vi.spyOn(process, "platform", "get").mockReturnValue("darwin")
	const lstat = fs.lstat.bind(fs)
	let fileLookups = 0
	vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
		const result = await lstat(...args)
		if (args[0] === local && "ctimeNs" in result && ++fileLookups % 2 === 0) {
			Object.defineProperty(result, "ctimeNs", { value: BigInt(result.ctimeNs) + 1n })
		}
		return result
	})
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(fileLookups).toBe(6)
})

it("warns when a project rule link leaves the workspace", async () => {
	const entry = path.join(workspace, ".roorules")
	const outside = path.join(sibling, "external.md")
	await fs.writeFile(outside, "external guidance")
	await fs.symlink(outside, entry)
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(await loadRuleFiles(workspace)).not.toContain("external guidance")
	expect(warning).toHaveBeenCalledWith(expect.stringContaining(entry))
})

it.each(["AGENTS.md", ".roo/rules/rule.md", ".roo/rules"])(
	"warns when %s points outside the workspace",
	async (name) => {
		const entry = path.join(workspace, name)
		const outside = path.join(sibling, "external.md")
		await fs.mkdir(path.dirname(entry), { recursive: true })
		await fs.writeFile(outside, "external guidance")
		await fs.symlink(name === ".roo/rules" ? sibling : outside, entry, "junction")
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		await addCustomInstructions("", "", workspace, "code", {
			settings: {
				useAgentRules: true,
				enableSubfolderRules: true,
				todoListEnabled: true,
				newTaskRequireTodos: false,
			},
		})
		expect(warning).toHaveBeenCalledWith(expect.stringContaining(entry))
	},
)
