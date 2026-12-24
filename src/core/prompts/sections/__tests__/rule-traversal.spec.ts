import fs from "fs/promises"
import os from "os"
import path from "path"

import { loadRuleFiles, type InstructionFailureCollector } from "../custom-instructions"

vi.mock("../../../../services/roo-config", () => ({
	getRooDirectoriesForCwd: (cwd: string) => [path.join(cwd, ".roo")],
	getAllRooDirectoriesForCwd: async (cwd: string) => [path.join(cwd, ".roo"), path.join(cwd, "child", ".roo")],
}))

let workspace: string
let rules: string

beforeEach(async () => {
	workspace = await fs.mkdtemp(path.join(os.tmpdir(), "roo-rule-traversal-"))
	rules = path.join(workspace, ".roo", "rules")
	await fs.mkdir(rules, { recursive: true })
})

afterEach(async () => {
	vi.restoreAllMocks()
	await fs.rm(workspace, { recursive: true, force: true })
})

it.skipIf(process.platform === "win32")("loads shared directories and files once across configured roots", async () => {
	const nested = path.join(rules, "nested")
	const childConfig = path.join(workspace, "child", ".roo")
	await fs.mkdir(nested)
	await fs.mkdir(childConfig, { recursive: true })
	const ruleFile = path.join(nested, "rule.md")
	await fs.writeFile(ruleFile, "shared rule content")
	await fs.symlink(ruleFile, path.join(rules, "alias.md"), "file")
	await fs.symlink(rules, path.join(childConfig, "rules"), "dir")
	const openDirectory = vi.spyOn(fs, "opendir")

	const prompt = await loadRuleFiles(workspace, true)
	expect(prompt.match(/shared rule content/g)).toHaveLength(1)
	expect(openDirectory.mock.calls.map(([directory]) => directory)).toEqual([rules, nested])
})

it("limits combined directory rule bytes and keeps other rules", async () => {
	const size = 3 * 1024 * 1024
	for (const filename of ["a.md", "b.md"]) {
		const file = path.join(rules, filename)
		await fs.writeFile(file, filename)
		await fs.truncate(file, size)
	}
	await fs.writeFile(path.join(rules, "c.md"), "small rule")

	const failures: InstructionFailureCollector = []
	const prompt = await loadRuleFiles(workspace, false, failures)
	expect(prompt).toContain("a.md")
	expect(prompt).not.toContain("b.md")
	expect(prompt).toContain("small rule")
	expect(failures).toEqual([{ sourcePath: path.join(rules, "b.md"), code: "EFBIG" }])
})

it("stops requests to the directory iterator when the entry budget runs out", async () => {
	let visited = 0
	const mockEntries = async function* () {
		for (let index = 0; index < 5000; index++) {
			visited++
			yield { name: "", isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }
		}
	}
	// The loader uses only the async iterator on the directory handle.
	vi.spyOn(fs, "opendir").mockResolvedValue(mockEntries() as unknown as Awaited<ReturnType<typeof fs.opendir>>)
	const failures: InstructionFailureCollector = []
	await loadRuleFiles(workspace, false, failures)
	expect(visited).toBeLessThan(5000)
	expect(failures).toEqual([{ sourcePath: rules, code: "E2BIG" }])
})
