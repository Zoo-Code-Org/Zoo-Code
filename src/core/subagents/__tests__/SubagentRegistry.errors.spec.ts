// npx vitest run core/subagents/__tests__/SubagentRegistry.errors.spec.ts

import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { parseSubagentMarkdown, SubagentRegistry } from "../SubagentRegistry"

async function makeTempRoot(): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), "zoo-subagent-errors-"))
}

async function writeAgent(root: string, relativePath: string, content: string): Promise<void> {
	const filePath = path.join(root, relativePath)
	await fs.mkdir(path.dirname(filePath), { recursive: true })
	await fs.writeFile(filePath, content, "utf8")
}

describe("parseSubagentMarkdown error paths", () => {
	it("returns an error when the markdown frontmatter cannot be parsed", () => {
		const result = parseSubagentMarkdown("---\n  nope\n---\nbody", {
			source: "project",
			filePath: "/workspace/.zoo/agents/broken.md",
		})

		expect(result.definition).toBeUndefined()
		expect(result.error).toContain("Invalid frontmatter")
	})

	it("returns an error when the frontmatter is present but the file body is empty", () => {
		// The empty-prompt guard trips after the frontmatter parses.
		const result = parseSubagentMarkdown("---\ndescription: x\n---\n   ", {
			source: "project",
			filePath: "/workspace/.zoo/agents/empty.md",
		})

		expect(result.definition).toBeUndefined()
		expect(result.error).toContain("empty system prompt")
	})

	it("skips an invalid frontmatter object that is undefined", () => {
		const result = parseSubagentMarkdown("body only", {
			source: "user",
			filePath: "/home/u/.zoo/agents/plain.md",
		})

		expect(result.definition?.name).toBe("plain")
	})
})

describe("SubagentRegistry load error paths", () => {
	let root: string
	let cwd: string
	let homeDir: string

	beforeEach(async () => {
		root = await makeTempRoot()
		cwd = path.join(root, "workspace")
		homeDir = path.join(root, "home")
		await fs.mkdir(cwd, { recursive: true })
		await fs.mkdir(homeDir, { recursive: true })
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	it("warns and skips a file that cannot be read", async () => {
		const warnings: string[] = []
		// A directory ends with .md but readFile rejects on it.
		await fs.mkdir(path.join(cwd, ".zoo", "agents", "opaque.md"), { recursive: true })

		const registry = new SubagentRegistry({
			cwd,
			homeDir,
			watch: false,
			onWarning: (message) => warnings.push(message),
		})
		await registry.load()

		expect(registry.has("opaque")).toBe(false)
		expect(warnings.some((message) => message.includes("Failed to read agent file"))).toBe(true)
		registry.dispose()
	})

	it("warns when a definition overrides a non-builtin agent", async () => {
		const warnings: string[] = []
		await writeAgent(homeDir, ".zoo/agents/explore.md", "---\ndescription: user explore\n---\nuser prompt")
		// The same name appears again via a higher-precedence location.
		await writeAgent(cwd, ".claude/agents/explore.md", "---\ndescription: claude explore\n---\nclaude prompt")

		const registry = new SubagentRegistry({
			cwd,
			homeDir,
			watch: false,
			onWarning: (message) => warnings.push(message),
		})
		await registry.load()

		expect(registry.get("explore")?.description).toBe("claude explore")
		expect(warnings.some((message) => message.includes("overrides an existing definition"))).toBe(true)
		registry.dispose()
	})

	it("warns and skips a file with invalid schema but keeps valid ones", async () => {
		const warnings: string[] = []
		await writeAgent(cwd, ".zoo/agents/bad.md", "---\ndescription: bad\nreadonly: yep\n---\nbody")
		await writeAgent(cwd, ".zoo/agents/good.md", "---\ndescription: good\n---\ngood prompt")

		const registry = new SubagentRegistry({
			cwd,
			homeDir,
			watch: false,
			onWarning: (message) => warnings.push(message),
		})
		await registry.load()

		expect(registry.has("good")).toBe(true)
		expect(registry.has("bad")).toBe(false)
		expect(warnings.some((message) => message.includes("Invalid"))).toBe(true)
		registry.dispose()
	})
})
