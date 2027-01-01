import fs from "fs/promises"
import os from "os"
import path from "path"

import { addCustomInstructions, loadRuleFiles } from "../custom-instructions"

const { home } = vi.hoisted(() => ({ home: vi.fn<() => string>() }))
vi.mock("os", async (importOriginal) => ({
	...(await importOriginal<typeof import("os")>()),
	homedir: home,
}))

describe("automatic rule access", () => {
	let fixture: string
	let workspace: string
	let globalRules: string
	let external: string

	beforeEach(async () => {
		fixture = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-rules-"))
		workspace = path.join(fixture, "workspace")
		home.mockReturnValue(path.join(fixture, "home"))
		globalRules = path.join(fixture, "home", ".roo", "rules")
		external = path.join(fixture, "workspace-other")
		await Promise.all([workspace, globalRules, external].map((dir) => fs.mkdir(dir, { recursive: true })))
		await fs.writeFile(path.join(globalRules, "global.md"), "user global guidance")
		await fs.writeFile(path.join(external, "sample.md"), "external sample")
	})

	afterEach(async () => {
		await fs.rm(fixture, { recursive: true, force: true })
	})

	it.each([".roo/rules", ".roo/rules-code", ".roo"] as const)(
		"does not enumerate an external rule directory linked at %s",
		async (location) => {
			const link = path.join(workspace, location)
			await fs.mkdir(path.dirname(link), { recursive: true })
			await fs.mkdir(path.join(external, "rules"), { recursive: true })
			await fs.writeFile(path.join(external, "rules", "nested.md"), "external sample")
			await fs.symlink(external, link, "junction")
			const readdir = vi.spyOn(fs, "readdir")
			try {
				const result = await addCustomInstructions("", "", workspace, "code")
				expect(result).toContain("user global guidance")
				expect(result).not.toContain("external sample")
				expect(readdir.mock.calls.every(([directory]) => !String(directory).startsWith(external))).toBe(true)
			} finally {
				readdir.mockRestore()
			}
		},
	)

	it.skipIf(process.platform === "win32")(
		"loads local links in alias order and excludes ignored or external targets",
		async () => {
			const rules = path.join(workspace, ".roo", "rules")
			const shared = path.join(workspace, "shared")
			await fs.mkdir(rules, { recursive: true })
			await fs.mkdir(shared)
			await fs.writeFile(path.join(workspace, ".rooignore"), "shared/private.md\n.roo/rules/alias-hidden.md\n")
			await fs.writeFile(path.join(shared, "z-last.md"), "first allowed rule")
			await fs.writeFile(path.join(shared, "a-first.md"), "second allowed rule")
			await fs.writeFile(path.join(shared, "private.md"), "ignored target")
			await fs.writeFile(path.join(shared, "visible.md"), "ignored through alias")
			await fs.symlink("../../shared/z-last.md", path.join(rules, "01-link.md"))
			await fs.symlink("../../shared/a-first.md", path.join(rules, "02-link.md"))
			await fs.symlink("../../shared/private.md", path.join(rules, "linked-private.md"))
			await fs.symlink("../../shared/visible.md", path.join(rules, "alias-hidden.md"))
			await fs.symlink(path.join(external, "sample.md"), path.join(workspace, "intermediate.md"))
			await fs.symlink("../../intermediate.md", path.join(rules, "chained.md"))
			const result = await loadRuleFiles(workspace)
			expect(result).toContain("user global guidance")
			expect(result).toContain("second allowed rule")
			expect(result.indexOf("first allowed rule")).toBeGreaterThan(-1)
			expect(result.indexOf("first allowed rule")).toBeLessThan(result.indexOf("second allowed rule"))
			expect(result).not.toMatch(/ignored target|ignored through alias|external sample/)
		},
	)

	it.skipIf(process.platform === "win32")("resolves relative links from a permitted linked directory", async () => {
		const linkedRules = path.join(workspace, "shared", "rules")
		await fs.mkdir(linkedRules, { recursive: true })
		await fs.mkdir(path.join(workspace, ".roo"))
		await fs.symlink(linkedRules, path.join(workspace, ".roo", "rules"), "junction")
		await fs.writeFile(path.join(workspace, "shared", "sample.md"), "shared guidance")
		await fs.symlink("../sample.md", path.join(linkedRules, "shared.md"))
		expect(await loadRuleFiles(workspace)).toContain("shared guidance")
	})

	it("accepts global rules when the user relocates the global configuration directory", async () => {
		const globalRoot = path.dirname(globalRules)
		const relocated = path.join(fixture, "global-config")
		await fs.rename(globalRoot, relocated)
		await fs.symlink(relocated, globalRoot, "junction")
		expect(await loadRuleFiles(workspace)).toContain("user global guidance")
	})

	it.skipIf(process.platform === "win32")(
		"applies the project policy to legacy mode rules and agent rules",
		async () => {
			await fs.writeFile(path.join(workspace, ".rooignore"), "private.md\n")
			await fs.writeFile(path.join(workspace, "private.md"), "ignored target")
			await fs.symlink("private.md", path.join(workspace, "AGENTS.md"))
			await fs.writeFile(path.join(workspace, "AGENT.md"), "agent fallback")
			await fs.symlink(path.join(external, "sample.md"), path.join(workspace, ".roorules-code"))
			await fs.writeFile(path.join(workspace, ".clinerules-code"), "mode fallback")
			const result = await addCustomInstructions("", "", workspace, "code")
			expect(result).toContain("agent fallback")
			expect(result).toContain("mode fallback")
			expect(result).not.toMatch(/ignored target|external sample/)
		},
	)
})
