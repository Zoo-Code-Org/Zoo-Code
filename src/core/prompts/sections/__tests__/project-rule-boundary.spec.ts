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
	const opened = await fs.open(outside, "r")
	const read = vi.spyOn(opened, "readFile")
	vi.spyOn(fs, "open").mockResolvedValueOnce(opened)
	await expect(readProjectRuleFile(workspace, local)).rejects.toMatchObject({ code: "ERR_RULE_PATH" })
	expect(read).not.toHaveBeenCalled()
	expect(opened.fd).toBe(-1)
})
