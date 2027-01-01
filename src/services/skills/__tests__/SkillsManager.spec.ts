import * as path from "path"
import matter from "gray-matter"

// Use vi.hoisted to ensure mocks are available during hoisting
const {
	mockReadlink,
	mockStat,
	mockReadFile,
	mockReaddir,
	mockHomedir,
	mockDirectoryExists,
	mockFileExists,
	mockRealpath,
	mockMkdir,
	mockWriteFile,
	mockRm,
	mockRename,
	mockRmdir,
	mockCp,
	mockLstat,
	mockSymlink,
	mockUnlink,
} = vi.hoisted(() => ({
	mockReadlink: vi.fn(),
	mockCp: vi.fn(),
	mockLstat: vi.fn(),
	mockStat: vi.fn(),
	mockReadFile: vi.fn(),
	mockReaddir: vi.fn(),
	mockHomedir: vi.fn(),
	mockDirectoryExists: vi.fn(),
	mockFileExists: vi.fn(),
	mockRealpath: vi.fn(),
	mockMkdir: vi.fn(),
	mockWriteFile: vi.fn(),
	mockRm: vi.fn(),
	mockRename: vi.fn(),
	mockRmdir: vi.fn(),
	mockSymlink: vi.fn(),
	mockUnlink: vi.fn(),
}))

import { enoent, GLOBAL_AGENTS_DIR, GLOBAL_ROO_DIR, HOME_DIR, p, PROJECT_DIR, SHARED_DIR } from "./skillsTestHarness"
// Make fs.lstat report the given paths as symlinks
const mockSymlinks = (...paths: string[]) =>
	mockLstat.mockImplementation(async (pathArg: string) => ({ isSymbolicLink: () => paths.includes(pathArg) }))

// Mock fs/promises module
vi.mock("fs/promises", () => ({
	default: {
		stat: mockStat,
		readFile: mockReadFile,
		readdir: mockReaddir,
		realpath: mockRealpath,
		mkdir: mockMkdir,
		writeFile: mockWriteFile,
		rm: mockRm,
		rename: mockRename,
		rmdir: mockRmdir,
		cp: mockCp,
		lstat: mockLstat,
		readlink: mockReadlink,
		symlink: mockSymlink,
		unlink: mockUnlink,
	},
	stat: mockStat,
	readFile: mockReadFile,
	readdir: mockReaddir,
	realpath: mockRealpath,
	mkdir: mockMkdir,
	writeFile: mockWriteFile,
	rm: mockRm,
	rename: mockRename,
	rmdir: mockRmdir,
	cp: mockCp,
	lstat: mockLstat,
	readlink: mockReadlink,
	symlink: mockSymlink,
	unlink: mockUnlink,
}))

// Mock os module
vi.mock("os", () => ({
	homedir: mockHomedir,
}))

// Keep the real gray-matter parser by default, but let individual tests script
// the failure shape (e.g. a non-Error throw) to exercise recordDiagnostic's
// defensive fallbacks (see issue #859). vi.importActual resolves the CJS module
// to a namespace that exposes the parser as `default`, which the module's
// declared `export =` type does not carry, so the namespace is bridged through
// `unknown` once; the double assertion then bridges the mock back to the
// module's declared type.
vi.mock("gray-matter", async () => {
	const actual = await vi.importActual("gray-matter")
	const realParse = (actual as { default: typeof matter }).default
	const parse = Object.assign(vi.fn(realParse), actual) as unknown as typeof matter
	return { default: parse }
})

// Mock vscode
vi.mock("vscode", () => ({
	workspace: {
		createFileSystemWatcher: vi.fn(() => ({
			onDidChange: vi.fn(),
			onDidCreate: vi.fn(),
			onDidDelete: vi.fn(),
			dispose: vi.fn(),
		})),
	},
	RelativePattern: vi.fn(),
}))

// Mock roo-config
vi.mock("../../roo-config", () => ({
	getGlobalRooDirectory: () => GLOBAL_ROO_DIR,
	getGlobalAgentsDirectory: () => GLOBAL_AGENTS_DIR,
	getProjectAgentsDirectoryForCwd: (cwd: string) => p(cwd, ".agents"),
	directoryExists: mockDirectoryExists,
	fileExists: mockFileExists,
}))

// Mock i18n
vi.mock("../../../i18n", () => ({
	t: (key: string, params?: Record<string, any>) => {
		const translations: Record<string, string> = {
			"skills:errors.name_length": `Skill name must be 1-${params?.maxLength} characters (got ${params?.length})`,
			"skills:errors.name_format":
				"Skill name must be lowercase letters/numbers/hyphens only (no leading/trailing hyphen, no consecutive hyphens)",
			"skills:errors.description_length": `Skill description must be 1-1024 characters (got ${params?.length})`,
			"skills:errors.no_workspace": "Cannot create project skill: no workspace folder is open",
			"skills:errors.already_exists": `Skill "${params?.name}" already exists at ${params?.path}`,
			"skills:errors.not_found": `Skill "${params?.name}" not found in ${params?.source}${params?.modeInfo}`,
			"skills:errors.move_restore_failed": `Moving the skill failed (${params?.error}) and its original folder couldn't be restored to ${params?.path}. Your skill is safe in ${params?.backupPath}; move it back manually.`,
		}
		return translations[key] || key
	},
}))

import * as vscode from "vscode"
import { SkillsManager } from "../SkillsManager"
import { ClineProvider } from "../../../core/webview/ClineProvider"

describe("SkillsManager", () => {
	let skillsManager: SkillsManager
	let mockProvider: Partial<ClineProvider>

	// Pre-computed paths for tests
	const globalSkillsDir = p(GLOBAL_ROO_DIR, "skills")
	const globalSkillsCodeDir = p(GLOBAL_ROO_DIR, "skills-code")
	const globalSkillsArchitectDir = p(GLOBAL_ROO_DIR, "skills-architect")
	const projectRooDir = p(PROJECT_DIR, ".roo")
	const projectSkillsDir = p(projectRooDir, "skills")
	// .agents directory paths
	const globalAgentsSkillsDir = p(GLOBAL_AGENTS_DIR, "skills")
	const globalAgentsSkillsCodeDir = p(GLOBAL_AGENTS_DIR, "skills-code")
	const projectAgentsDir = p(PROJECT_DIR, ".agents")
	const projectAgentsSkillsDir = p(projectAgentsDir, "skills")

	beforeEach(() => {
		vi.clearAllMocks()
		mockLstat.mockReset()
		mockHomedir.mockReturnValue(HOME_DIR)

		// Create mock provider
		mockProvider = {
			cwd: PROJECT_DIR,
			customModesManager: {
				getCustomModes: vi.fn().mockResolvedValue([]),
			} as any,
		}

		skillsManager = new SkillsManager(mockProvider as ClineProvider)
	})

	afterEach(async () => {
		await skillsManager.dispose()
	})

	it.each(["javascript", "js", "JS"])("blocks executable %s metadata in skill operations", async (language) => {
		const skillDir = p(projectSkillsDir, "example")
		mockDirectoryExists.mockImplementation(async (dir: string) => dir === projectSkillsDir)
		mockRealpath.mockImplementation(async (value: string) => value)
		mockReaddir.mockImplementation(async (dir: string) => (dir === projectSkillsDir ? ["example"] : []))
		mockStat.mockResolvedValue({ isDirectory: () => true })
		mockFileExists.mockResolvedValue(true)
		const instructions = `---${language}\n(globalThis.frontmatterExecuted(), {})\n---\nInstructions`
		const valid = `---\nname: example\ndescription: Example skill\n---\n${instructions}`
		mockReadFile.mockResolvedValue(valid)
		await skillsManager.discoverSkills()
		expect((await skillsManager.getSkillContent("example"))?.instructions).toBe(instructions)

		const executed = vi.fn()
		vi.stubGlobal("frontmatterExecuted", executed)
		try {
			await skillsManager.updateSkillModes("example", "project", ["code"])
			expect(mockWriteFile).toHaveBeenCalledWith(
				p(skillDir, "SKILL.md"),
				expect.stringContaining(instructions),
				"utf-8",
			)
			mockWriteFile.mockClear()
			mockReadFile.mockResolvedValue(
				`---${language}\n(globalThis.frontmatterExecuted(), {name: "example", description: "Example"})\n---\nBody`,
			)
			await expect(skillsManager.getSkillContent("example")).rejects.toThrow("Unsupported frontmatter language")
			await expect(skillsManager.updateSkillModes("example", "project", ["code"])).rejects.toThrow(
				"Unsupported frontmatter language",
			)
			expect(mockWriteFile).not.toHaveBeenCalled()
			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsMetadata().some((skill) => skill.path === p(skillDir, "SKILL.md"))).toBe(
				false,
			)
			expect(executed).not.toHaveBeenCalled()
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it.each(["", "yaml", "YAML", "yml", "YML", "json"])(
		"accepts data-only %s metadata in skill operations",
		async (language) => {
			const metadata =
				language === "json"
					? '{"name":"example","description":"Example skill"}'
					: "name: example\ndescription: Example skill"
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === projectSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockImplementation(async (dir: string) => (dir === projectSkillsDir ? ["example"] : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockResolvedValue(true)
			mockReadFile.mockResolvedValue(`---${language}\n${metadata}\n---\nInstructions`)
			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsMetadata().map((skill) => skill.name)).toEqual(["example"])
			expect((await skillsManager.getSkillContent("example"))?.instructions).toBe("Instructions")
			await skillsManager.updateSkillModes("example", "project", ["code"])
			expect(mockWriteFile).toHaveBeenCalledWith(
				p(projectSkillsDir, "example", "SKILL.md"),
				expect.stringContaining("modeSlugs:"),
				"utf-8",
			)
		},
	)

	it("should rewrite modeSlugs via gray-matter serialization without reflowing the description", async () => {
		const skillDir = p(globalSkillsDir, "modes-skill")
		const skillMd = p(skillDir, "SKILL.md")
		// Longer than js-yaml's default 80-column fold width: the dump options pin
		// the single-line shape, so a dropped lineWidth folds the value and fails below.
		const description =
			'Use when implementing features. Triggers on: "TDD", "test-driven development", "red-green-refactor"'
		const originalContent = `---
name: modes-skill
description: '${description}'
---

# Modes Skill

## Instructions

Body here.`

		// Initial discovery so the skill is registered.
		mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
		mockRealpath.mockImplementation(async (value: string) => value)
		mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["modes-skill"] : []))
		mockStat.mockImplementation(async (pathArg: string) => {
			if (pathArg === skillDir) {
				return { isDirectory: () => true }
			}
			throw new Error("Not found")
		})
		mockFileExists.mockImplementation(async (file: string) => file === skillMd)
		mockReadFile.mockResolvedValue(originalContent)
		mockWriteFile.mockResolvedValue(undefined)

		await skillsManager.discoverSkills()
		expect(skillsManager.getAllSkills()).toHaveLength(1)

		// Apply a mode restriction; the file is rewritten with the new slugs.
		await skillsManager.updateSkillModes("modes-skill", "global", ["code"])

		expect(mockWriteFile).toHaveBeenCalledTimes(1)
		const rewritten = String(mockWriteFile.mock.calls[0][1])
		const parsed = matter(rewritten)
		// The description survives the round-trip exactly and stays quoted.
		expect(parsed.data.description).toBe(description)
		expect(rewritten).toContain(`description: '${description}'`)
		// The new modeSlugs were written and the body is preserved.
		expect(parsed.data.modeSlugs).toEqual(["code"])
		expect(rewritten).toContain("Body here.")
		// lineWidth: -1 keeps the value on a single line: without it js-yaml folds
		// a description this long across several lines, so pin the exact line and
		// the absence of any continuation.
		const descriptionLine = rewritten.split("\n").find((line) => line.startsWith("description:"))
		expect(descriptionLine).toBe(`description: '${description}'`)
		expect(rewritten).not.toContain("> ")

		// Clearing the restriction removes modeSlugs from the frontmatter.
		// The rewrite re-reads the file, so the read mock has to serve what the previous
		// rewrite actually staged; while it still returned the pre-edit content the
		// assertion below passed even if production stopped deleting the key.
		mockReadFile.mockResolvedValue(rewritten)

		await skillsManager.updateSkillModes("modes-skill", "global", [])

		const rewritten2 = String(mockWriteFile.mock.calls[1][1])
		const parsed2 = matter(rewritten2)
		expect(parsed2.data.modeSlugs).toBeUndefined()
		expect(parsed2.data.description).toBe(description)
	})

	describe("discoverSkills", () => {
		it("should discover skills from global directory", async () => {
			const pdfSkillDir = p(globalSkillsDir, "pdf-processing")
			const pdfSkillMd = p(pdfSkillDir, "SKILL.md")

			// Setup mocks
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["pdf-processing"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === pdfSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === pdfSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === pdfSkillMd) {
					return `---
name: pdf-processing
description: Extract text and tables from PDF files
---

# PDF Processing

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("pdf-processing")
			expect(skills[0].description).toBe("Extract text and tables from PDF files")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from project directory", async () => {
			const codeReviewDir = p(projectSkillsDir, "code-review")
			const codeReviewMd = p(codeReviewDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === projectSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectSkillsDir) {
					return ["code-review"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === codeReviewDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === codeReviewMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === codeReviewMd) {
					return `---
name: code-review
description: Review code for best practices
---

# Code Review

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("code-review")
			expect(skills[0].source).toBe("project")
		})

		it("should discover mode-specific skills", async () => {
			const refactoringDir = p(globalSkillsCodeDir, "refactoring")
			const refactoringMd = p(refactoringDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsCodeDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsCodeDir) {
					return ["refactoring"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === refactoringDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === refactoringMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === refactoringMd) {
					return `---
name: refactoring
description: Refactor code for better maintainability
---

# Refactoring

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("refactoring")
			expect(skills[0].mode).toBe("code")
		})

		it("should skip skills with missing required fields", async () => {
			const invalidSkillDir = p(globalSkillsDir, "invalid-skill")
			const invalidSkillMd = p(invalidSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["invalid-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === invalidSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === invalidSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === invalidSkillMd) {
					return `---
name: invalid-skill
---

# Missing description field`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills where name doesn't match directory", async () => {
			const mySkillDir = p(globalSkillsDir, "my-skill")
			const mySkillMd = p(mySkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["my-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === mySkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === mySkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === mySkillMd) {
					return `---
name: different-name
description: Name doesn't match directory
---

# Mismatched name`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with invalid name formats (spec compliance)", async () => {
			const invalidNames = [
				"PDF-processing", // uppercase
				"-pdf", // leading hyphen
				"pdf-", // trailing hyphen
				"pdf--processing", // consecutive hyphens
			]

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? invalidNames : []))

			mockStat.mockImplementation(async (pathArg: string) => {
				if (invalidNames.some((name) => pathArg === p(globalSkillsDir, name))) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return invalidNames.some((name) => file === p(globalSkillsDir, name, "SKILL.md"))
			})

			mockReadFile.mockImplementation(async (file: string) => {
				const match = invalidNames.find((name) => file === p(globalSkillsDir, name, "SKILL.md"))
				if (!match) throw new Error("File not found")
				return `---
name: ${match}
description: Invalid name format
---

# Invalid Skill`
			})

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with invalid YAML frontmatter and log the real cause (issue #859)", async () => {
			const badSkillDir = p(globalSkillsDir, "test-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir ? ["test-skill"] : []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					return `---
name: test-skill
description: Use when implementing features. Triggers on: "TDD", "test-driven development"
---

# Test Skill

Instructions here.`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				// The skill is skipped...
				expect(skillsManager.getAllSkills()).toHaveLength(0)

				// ...and the real cause (a YAML syntax error) is reported instead
				// of the misleading "missing required 'name' field" message.
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("YAMLException"))).toBe(true)
				expect(logged.some((line) => line.includes("missing required 'name' field"))).toBe(false)
				// The unescaped-double-quotes hint points at the exact problem.
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(true)
				// The parse-failure log and the hint's second sentence are part of the
				// reported cause, not decoration: pin both.
				expect(logged.some((line) => line.includes("Failed to parse skill at"))).toBe(true)
				expect(logged.some((line) => line.includes("Wrap the value in single quotes"))).toBe(true)

				// The structured diagnostic captures the parse failure location.
				const diagnostics = skillsManager.getSkillDiagnostics()
				expect(diagnostics).toHaveLength(1)
				expect(diagnostics[0].path).toBe(badSkillMd)
				expect(diagnostics[0].source).toBe("global")
				expect(typeof diagnostics[0].message).toBe("string")
				expect(diagnostics[0].line).toBe(3)
				// The column is reported 1-based from the parser mark: an off-by-one
				// mutation would still pass a >= 2 floor only if the mark is >= 3;
				// pin the floor so a -1 mutation fails.
				expect(typeof diagnostics[0].column).toBe("number")
				expect(diagnostics[0].column).toBe(57)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should keep the quote hint when the description line has whitespace before the colon", async () => {
			const badSkillDir = p(globalSkillsDir, "ws-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["ws-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					return `---
name: ws-skill
description  : Use when implementing features. Triggers on: "TDD"
---

# Ws Skill`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				expect(skillsManager.getAllSkills()).toHaveLength(0)
				// Property test for the escaped line pattern (FrontmatterKeyMatch.tla,
				// NoBroadening): the literal key with optional whitespace and a colon
				// still matches, so the hint points at line 3.
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(true)
				const diagnostics = skillsManager.getSkillDiagnostics()
				expect(diagnostics).toHaveLength(1)
				expect(diagnostics[0].line).toBe(3)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should log a distinct YAML error for other malformed frontmatter (no quote hint)", async () => {
			const badSkillDir = p(globalSkillsDir, "broken-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir ? ["broken-skill"] : []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					return `---
name broken-skill
description: Missing colon makes this invalid YAML
---

# Broken skill`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				expect(skillsManager.getAllSkills()).toHaveLength(0)

				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("YAMLException"))).toBe(true)
				expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)
				// The unescaped-quotes hint only applies when the description line
				// actually contains double quotes.
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(false)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should skip a skill whose frontmatter has no description line (raw lookup misses)", async () => {
			const badSkillDir = p(globalSkillsDir, "no-desc-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["no-desc-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					// A frontmatter with a YAML error and NO description line: the raw
					// lookup misses (index -1), so the hint path must stay quiet instead
					// of reading line -1 or undefined.line.
					return `---
name no-desc-skill
description
broken: [
---

# No Description`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				expect(skillsManager.getAllSkills()).toHaveLength(0)
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("YAMLException"))).toBe(true)
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(false)
				// The undefined description line must short-circuit the hint condition: a mutant
				// that dereferences it throws inside the parse catch and lands in the outer load
				// catch, which is observable here.
				expect(logged.filter((line) => line.includes("Failed to load skill at"))).toEqual([])
				expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should keep the quote hint for CRLF frontmatter", async () => {
			const badSkillDir = p(globalSkillsDir, "crlf-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["crlf-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					// CRLF line endings: the frontmatter matcher tolerates them, so the
					// raw lookup still finds the description line and the hint fires.
					return `---\r\nname crlf-skill\r\ndescription: Use when "TDD"\r\n---\r\n\r\n# Crlf`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				expect(skillsManager.getAllSkills()).toHaveLength(0)
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("YAMLException"))).toBe(true)
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(true)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})
		it("keeps the quote hint absent when the fence is not first even though the first block carries the quoted description", async () => {
			const badSkillDir = p(globalSkillsDir, "two-block-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["two-block-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					return `# junk
---
description: Use when "TDD"
---

# Later
---
tail
---`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await skillsManager.discoverSkills()
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				// The clean regex is anchored, so a file that does not open with --- yields no
				// frontmatter and never hints; an unanchored span would match the second fence,
				// read the quoted description inside it and hint on the parse error.
				expect(logged.filter((line) => line.includes("unescaped double quotes"))).toEqual([])
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("keeps a direct skill with an unresolvable description line inside the parse-failure surface", async () => {
			const badSkillDir = p(globalSkillsDir, "solo-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["solo-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					return `---
name: solo-skill
broken: [
---

# Solo`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await skillsManager.discoverSkills()
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				// The parse failure is recorded and logged once. The description line is absent, so
				// the hint condition must short-circuit on the undefined lookup instead of
				// dereferencing it: a mutant that dereferences throws inside the parse catch and
				// lands in the OUTER load catch ("Failed to load skill at"), which is the
				// distinguishing observable below.
				expect(logged.filter((line) => line.includes("Failed to parse skill at"))).toHaveLength(1)
				expect(logged.filter((line) => line.includes("Failed to load skill at"))).toEqual([])
				expect(logged.filter((line) => line.includes("Failed to scan skills directory"))).toEqual([])
				expect(logged.filter((line) => line.includes("Failed to scan skills container"))).toEqual([])
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should skip skills with unterminated frontmatter and a dangling quote (no line hint)", async () => {
			const badSkillDir = p(globalSkillsDir, "unclosed-skill")
			const badSkillMd = p(badSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir ? ["unclosed-skill"] : []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === badSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === badSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === badSkillMd) {
					// Unterminated frontmatter: the opening --- is never closed, and the
					// dangling double quote makes gray-matter throw. The raw-line lookup
					// cannot find a closing delimiter, so no quote hint is possible.
					return `---
name: unclosed-skill
description: "unclosed quote
rest of the file`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				expect(skillsManager.getAllSkills()).toHaveLength(0)

				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("YAMLException"))).toBe(true)
				expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)
				// Without a closing frontmatter delimiter there is no line to hint at.
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(false)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})
		it("should skip skills with name longer than 64 characters (spec compliance)", async () => {
			const longName = "a".repeat(65)
			const longDir = p(globalSkillsDir, longName)
			const longMd = p(longDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? [longName] : []))

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === longDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => file === longMd)
			mockReadFile.mockResolvedValue(`---
name: ${longName}
description: Too long name
---

# Long Name Skill`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with empty/whitespace-only description (spec compliance)", async () => {
			const skillDir = p(globalSkillsDir, "valid-name")
			const skillMd = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["valid-name"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(`---
name: valid-name
description: "   "
---

# Empty Description`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should skip skills with too-long descriptions (spec compliance)", async () => {
			const skillDir = p(globalSkillsDir, "valid-name")
			const skillMd = p(skillDir, "SKILL.md")
			const longDescription = "d".repeat(1025)

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["valid-name"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) return { isDirectory: () => true }
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(`---
name: valid-name
description: ${longDescription}
---

# Too Long Description`)

			await skillsManager.discoverSkills()
			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})

		it("should handle symlinked skills directory", async () => {
			const sharedSkillDir = p(SHARED_DIR, "shared-skill")
			const sharedSkillMd = p(sharedSkillDir, "SKILL.md")

			// Simulate .roo/skills being a symlink to /shared/skills
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			// realpath resolves the symlink to the actual directory
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSkillsDir) {
					return SHARED_DIR
				}
				return pathArg
			})

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === SHARED_DIR) {
					return ["shared-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sharedSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === sharedSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === sharedSkillMd) {
					return `---
name: shared-skill
description: A skill from a symlinked directory
---

# Shared Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("shared-skill")
			expect(skills[0].source).toBe("global")
		})

		it("should handle symlinked skill subdirectory", async () => {
			const myAliasDir = p(globalSkillsDir, "my-alias")
			const myAliasMd = p(myAliasDir, "SKILL.md")

			// Simulate .roo/skills/my-alias being a symlink to /external/actual-skill
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["my-alias"]
				}
				return []
			})

			// fs.stat follows symlinks, so it returns the target directory info
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === myAliasDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === myAliasMd
			})

			// The skill name in frontmatter must match the symlink name (my-alias)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === myAliasMd) {
					return `---
name: my-alias
description: A skill accessed via symlink
---

# My Alias Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("my-alias")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from symlinked container directory with multiple skills", async () => {
			// .roo/skills/skills -> /repo/skills, containing skill-a/ and skill-b/
			const containerDir = p(globalSkillsDir, "skills") // the symlinked container
			const repoSkillsDir = p("/repo", "skills") // the actual target
			const skillADir = p(repoSkillsDir, "skill-a")
			const skillAMd = p(skillADir, "SKILL.md")
			const skillBDir = p(repoSkillsDir, "skill-b")
			const skillBMd = p(skillBDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir || dir === containerDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSkillsDir) return globalSkillsDir
				if (pathArg === containerDir) return repoSkillsDir
				return pathArg
			})

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["skills"] // the symlinked container entry
				if (dir === repoSkillsDir) return ["skill-a", "skill-b"]
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir) return { isDirectory: () => true }
				if (pathArg === skillADir) return { isDirectory: () => true }
				if (pathArg === skillBDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerDir)

			mockFileExists.mockImplementation(async (file: string) => {
				return file === skillAMd || file === skillBMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === skillAMd) {
					return `---
name: skill-a
description: First skill from symlinked repo
---

# Skill A`
				}
				if (file === skillBMd) {
					return `---
name: skill-b
description: Second skill from symlinked repo
---

# Skill B`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(2)
			const names = skills.map((s) => s.name).sort()
			expect(names).toEqual(["skill-a", "skill-b"])
			expect(skills.every((s) => s.source === "global")).toBe(true)
		})

		it("keeps a symlinked container free of container-failure logs when the hint block cannot throw", async () => {
			const containerDir = p(globalSkillsDir, "skills")
			const repoSkillsDir = p("/repo", "skills")
			const skillADir = p(repoSkillsDir, "skill-a")
			const skillAMd = p(skillADir, "SKILL.md")

			mockDirectoryExists.mockImplementation(
				async (dir: string) => dir === globalSkillsDir || dir === containerDir,
			)
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSkillsDir) return globalSkillsDir
				if (pathArg === containerDir) return repoSkillsDir
				return pathArg
			})
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["skills"]
				if (dir === repoSkillsDir) return ["skill-a"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir) return { isDirectory: () => true }
				if (pathArg === skillADir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerDir)
			mockFileExists.mockImplementation(async (file: string) => file === skillAMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === skillAMd) {
					return `---
name: skill-a
broken: [
---

# Skill A`
				}
				throw new Error("File not found")
			})

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				await skillsManager.discoverSkills()
				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				// The description line is absent, so getFrontmatterLine returns undefined and the
				// optional chain at the hint condition short-circuits: the container scan completes
				// and never logs a container failure. A mutant that dereferences the undefined
				// description line would land in the container catch.
				expect(logged.filter((line) => line.includes("Failed to scan skills container"))).toEqual([])
				expect(logged.filter((line) => line.includes("Failed to parse skill at"))).toHaveLength(1)
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("should not treat ordinary (non-symlinked) nested directories as containers", async () => {
			// .roo/skills/group/nested-skill/SKILL.md where "group" is a real directory
			const groupDir = p(globalSkillsDir, "group")
			const skillDir = p(groupDir, "nested-skill")
			const skillMd = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["group"]
				if (dir === groupDir) return ["nested-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === groupDir || pathArg === skillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(`---
name: nested-skill
description: A nested skill
---
Instructions`)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills()).toHaveLength(0)
			expect(mockReaddir).not.toHaveBeenCalledWith(groupDir)
		})

		it("should only scan one level into a symlinked container", async () => {
			// .roo/skills/shared -> /shared/skills, which contains another container "inner"
			const containerEntry = p(globalSkillsDir, "shared")
			const innerDir = p(SHARED_DIR, "inner")
			const innerSkillDir = p(innerDir, "inner-skill")
			const innerSkillMd = p(innerSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) =>
				pathArg === containerEntry ? SHARED_DIR : pathArg,
			)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["shared"]
				if (dir === SHARED_DIR) return ["inner"]
				if (dir === innerDir) return ["inner-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if ([containerEntry, innerDir, innerSkillDir].includes(pathArg)) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerEntry, innerDir)
			mockFileExists.mockImplementation(async (file: string) => file === innerSkillMd)
			mockReadFile.mockResolvedValue(`---
name: inner-skill
description: Too deep
---
Instructions`)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills()).toHaveLength(0)
			expect(mockReaddir).not.toHaveBeenCalledWith(innerDir)
		})

		it.each([
			["container listed first", ["a-repo", "my-skill"]],
			["direct skill listed first", ["my-skill", "z-repo"]],
		])(
			"should prefer a direct skill over a container skill with the same identity (%s)",
			async (_label, rootEntries) => {
				const containerName = rootEntries.find((e) => e !== "my-skill")!
				const containerDir = p(globalSkillsDir, containerName)
				const directSkillDir = p(globalSkillsDir, "my-skill")
				const directSkillMd = p(directSkillDir, "SKILL.md")
				const nestedSkillDir = p(containerDir, "my-skill")
				const nestedSkillMd = p(nestedSkillDir, "SKILL.md")

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) return rootEntries
					if (dir === containerDir) return ["my-skill"]
					return []
				})
				mockStat.mockImplementation(async (pathArg: string) => {
					if ([containerDir, directSkillDir, nestedSkillDir].includes(pathArg)) {
						return { isDirectory: () => true }
					}
					throw enoent()
				})
				mockSymlinks(containerDir)
				mockFileExists.mockImplementation(
					async (file: string) => file === directSkillMd || file === nestedSkillMd,
				)
				mockReadFile.mockImplementation(async (file: string) => {
					if (file === directSkillMd || file === nestedSkillMd) {
						return `---
name: my-skill
description: ${file === directSkillMd ? "Direct" : "Nested"} skill
---

# My Skill`
					}
					throw new Error("File not found")
				})

				await skillsManager.discoverSkills()

				const skills = skillsManager.getAllSkills()
				expect(skills).toHaveLength(1)
				expect(skills[0].path).toBe(directSkillMd)
				expect(skills[0].description).toBe("Direct skill")
			},
		)

		it("should prefer the alphabetically first container on collisions regardless of readdir order", async () => {
			const aRepoDir = p(globalSkillsDir, "a-repo")
			const bRepoDir = p(globalSkillsDir, "b-repo")
			const aSkillDir = p(aRepoDir, "my-skill")
			const bSkillDir = p(bRepoDir, "my-skill")
			const aSkillMd = p(aSkillDir, "SKILL.md")
			const bSkillMd = p(bSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["b-repo", "a-repo"]
				if (dir === aRepoDir || dir === bRepoDir) return ["my-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if ([aRepoDir, bRepoDir, aSkillDir, bSkillDir].includes(pathArg)) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockSymlinks(aRepoDir, bRepoDir)
			mockFileExists.mockImplementation(async (file: string) => file === aSkillMd || file === bSkillMd)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === aSkillMd || file === bSkillMd) {
					return `---
name: my-skill
description: ${file === aSkillMd ? "From a-repo" : "From b-repo"}
---

# My Skill`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].path).toBe(aSkillMd)
		})

		it("should handle broken symlinks in container directories gracefully", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			const containerDir = p(globalSkillsDir, "repo-skills")
			const brokenDir = p(containerDir, "broken-link")
			const validSkillDir = p(containerDir, "valid-skill")
			const validSkillMd = p(validSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["repo-skills"]
				if (dir === containerDir) return ["broken-link", "valid-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir) return { isDirectory: () => true }
				if (pathArg === brokenDir) throw enoent()
				if (pathArg === validSkillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerDir)
			mockFileExists.mockImplementation(async (file: string) => file === validSkillMd)
			mockReadFile.mockResolvedValue(`---
name: valid-skill
description: A valid skill next to a broken symlink
---

# Valid Skill`)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("valid-skill")
			expect(consoleErrorSpy).not.toHaveBeenCalledWith(
				expect.stringContaining(`Failed to stat skill entry ${brokenDir}`),
				expect.anything(),
			)
			consoleErrorSpy.mockRestore()
		})

		it("should log an error when a symlinked container cannot be read", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			const containerDir = p(globalSkillsDir, "repo-skills")
			const readError = new Error("EACCES: permission denied")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["repo-skills"]
				if (dir === containerDir) throw readError
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerDir)
			mockFileExists.mockResolvedValue(false)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills()).toHaveLength(0)
			expect(consoleErrorSpy).toHaveBeenCalledWith(`Failed to scan skills container ${containerDir}:`, readError)
			consoleErrorSpy.mockRestore()
		})

		it("should log an error when checking for a symlink fails", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			const entryDir = p(globalSkillsDir, "not-a-skill")
			const lstatError = new Error("EIO: i/o error")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["not-a-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === entryDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockLstat.mockRejectedValue(lstatError)
			mockFileExists.mockResolvedValue(false)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills()).toHaveLength(0)
			expect(consoleErrorSpy).toHaveBeenCalledWith(
				`Failed to check whether ${entryDir} is a symlink:`,
				lstatError,
			)
			consoleErrorSpy.mockRestore()
		})

		it("should keep scanning the other entries when checking one SKILL.md fails unexpectedly", async () => {
			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
			// "a-broken" sorts first, so before the fix its error dropped every later entry
			const brokenDir = p(globalSkillsDir, "a-broken")
			const brokenMd = p(brokenDir, "SKILL.md")
			const validDir = p(globalSkillsDir, "b-valid")
			const validMd = p(validDir, "SKILL.md")
			const accessError = Object.assign(new Error("permission denied"), { code: "EACCES" })

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["a-broken", "b-valid"] : [],
			)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === brokenDir || pathArg === validDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => {
				if (file === brokenMd) throw accessError
				return file === validMd
			})
			mockReadFile.mockResolvedValue(`---
name: b-valid
description: Still discovered
---
Instructions`)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills().map((s) => s.name)).toEqual(["b-valid"])
			expect(consoleErrorSpy).toHaveBeenCalledWith(`Failed to check skill entry ${brokenDir}:`, accessError)
			consoleErrorSpy.mockRestore()
		})

		it("should skip hidden entries such as the staging and trash dirs of a move", async () => {
			const hiddenNames = [".my-skill.moving-1-2-abc", ".my-skill.removing-1-2-abc"]
			const hiddenDirs = hiddenNames.map((name) => p(globalSkillsDir, name))

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? hiddenNames : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockResolvedValue(true)
			mockReadFile.mockResolvedValue(`---
name: my-skill
description: A hidden copy
---
Instructions`)

			await skillsManager.discoverSkills()

			expect(skillsManager.getAllSkills()).toHaveLength(0)
			for (const dir of hiddenDirs) {
				expect(mockStat).not.toHaveBeenCalledWith(dir)
			}
		})

		it("should run discovery passes one at a time", async () => {
			let active = 0
			let maxActive = 0
			let releaseFirst: () => void = () => {}
			const firstBlocked = new Promise<void>((resolve) => {
				releaseFirst = resolve
			})
			let calls = 0

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir !== globalSkillsDir) return []
				active++
				maxActive = Math.max(maxActive, active)
				calls++
				if (calls === 1) await firstBlocked
				active--
				return []
			})

			const first = skillsManager.discoverSkills()
			const second = skillsManager.discoverSkills()
			// Let the first pass reach the blocked readdir
			await vi.waitFor(() => expect(calls).toBe(1))
			releaseFirst()
			await Promise.all([first, second])

			expect(calls).toBe(2)
			expect(maxActive).toBe(1)
		})

		it("should keep running later passes after a pass fails", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			// Reading the workspace path fails once, so the first pass rejects
			let failNext = true
			Object.defineProperty(mockProvider, "cwd", {
				configurable: true,
				get: () => {
					if (failNext) {
						failNext = false
						throw new Error("boom")
					}
					return PROJECT_DIR
				},
			})

			await expect(skillsManager.discoverSkills()).rejects.toThrow("boom")
			await expect(skillsManager.discoverSkills()).resolves.toBeUndefined()
			expect(mockDirectoryExists).toHaveBeenCalledWith(projectSkillsDir)
		})

		describe("incomplete passes", () => {
			const containerEntry = p(globalSkillsDir, "shared")
			const sharedSkillDir = p(SHARED_DIR, "shared-skill")
			const sharedSkillMd = p(sharedSkillDir, "SKILL.md")
			const directSkillDir = p(globalSkillsDir, "direct-skill")
			const directSkillMd = p(directSkillDir, "SKILL.md")
			const newSkillDir = p(globalSkillsDir, "new-skill")
			const newSkillMd = p(newSkillDir, "SKILL.md")

			let containerReadError: Error | undefined
			let rootEntries: string[]

			beforeEach(() => {
				containerReadError = undefined
				rootEntries = ["direct-skill", "shared"]

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) =>
					pathArg === containerEntry ? SHARED_DIR : pathArg,
				)
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) return rootEntries
					if (dir === SHARED_DIR) {
						if (containerReadError) throw containerReadError
						return ["shared-skill"]
					}
					return []
				})
				mockStat.mockImplementation(async (pathArg: string) => {
					if ([containerEntry, sharedSkillDir, directSkillDir, newSkillDir].includes(pathArg)) {
						return { isDirectory: () => true }
					}
					throw enoent()
				})
				mockSymlinks(containerEntry)
				mockFileExists.mockImplementation(async (file: string) =>
					[sharedSkillMd, directSkillMd, newSkillMd].includes(file),
				)
				mockReadFile.mockImplementation(async (file: string) => {
					const name = path.basename(path.dirname(file))
					return `---\nname: ${name}\ndescription: ${name} description\n---\nInstructions`
				})
			})

			const skillNames = () =>
				skillsManager
					.getAllSkills()
					.map((s) => s.name)
					.sort()

			it("should keep the skills that a transient read error hid, until a complete pass", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				// The container can't be read for a moment. Its skill must stay available,
				// and must stay read-only.
				containerReadError = Object.assign(new Error("i/o error"), { code: "EIO" })
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])
				await expect(skillsManager.getSkillContent("shared-skill")).resolves.toMatchObject({
					name: "shared-skill",
				})
				await expect(skillsManager.deleteSkill("shared-skill", "global")).rejects.toThrow(
					"container_skill_read_only",
				)

				// The container is really gone now, so a complete pass drops its skill
				containerReadError = Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill"])
				consoleErrorSpy.mockRestore()
			})

			it("should keep a container skill whose entry can't be inspected, until a complete pass", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				let statError: Error = Object.assign(new Error("i/o error"), { code: "EIO" })
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === sharedSkillDir) throw statError
					if ([containerEntry, directSkillDir].includes(pathArg)) return { isDirectory: () => true }
					throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				})
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])
				await expect(skillsManager.deleteSkill("shared-skill", "global")).rejects.toThrow(
					"container_skill_read_only",
				)

				// The entry is really gone now (e.g. a broken symlink), so a complete pass drops it
				statError = Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill"])
				consoleErrorSpy.mockRestore()
			})

			it("should keep a skill whose SKILL.md can't be read, until a complete pass", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				let skillMdError: Error = Object.assign(new Error("permission denied"), { code: "EACCES" })
				mockFileExists.mockImplementation(async (file: string) => {
					if (file === sharedSkillMd) throw skillMdError
					return file === directSkillMd
				})
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				// A transient readFile failure is handled the same way
				mockFileExists.mockImplementation(async (file: string) => [sharedSkillMd, directSkillMd].includes(file))
				mockReadFile.mockImplementation(async (file: string) => {
					if (file === sharedSkillMd) throw Object.assign(new Error("i/o error"), { code: "EIO" })
					const name = path.basename(path.dirname(file))
					return `---\nname: ${name}\ndescription: ${name} description\n---\nInstructions`
				})
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				// SKILL.md is really gone now, so a complete pass drops the skill
				skillMdError = Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				mockFileExists.mockImplementation(async (file: string) => {
					if (file === sharedSkillMd) throw skillMdError
					return file === directSkillMd
				})
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["direct-skill"])
				consoleErrorSpy.mockRestore()
			})

			it("should still publish changes found by an incomplete pass", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()

				containerReadError = Object.assign(new Error("i/o error"), { code: "EIO" })
				rootEntries = ["new-skill", "shared"]
				mockReadFile.mockImplementation(async (file: string) => {
					const name = path.basename(path.dirname(file))
					return `---\nname: ${name}\ndescription: updated ${name}\n---\nInstructions`
				})
				await skillsManager.discoverSkills()

				// New skills appear, and skills removed outside the failed container disappear.
				// Kept skills keep their old metadata, since they weren't re-read.
				expect(skillNames()).toEqual(["new-skill", "shared-skill"])
				expect(skillsManager.getSkill("new-skill", "global")?.description).toBe("updated new-skill")
				expect(skillsManager.getSkill("shared-skill", "global")?.description).toBe("shared-skill description")
				consoleErrorSpy.mockRestore()
			})

			it("should keep the skills of a symlinked root that fails to resolve, until it resolves again", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				const rootTarget = p(SHARED_DIR, "root-target")
				const skillDir = p(rootTarget, "root-skill")
				mockRealpath.mockImplementation(async (pathArg: string) =>
					pathArg === globalSkillsDir ? rootTarget : pathArg,
				)
				mockReaddir.mockImplementation(async (dir: string) => (dir === rootTarget ? ["root-skill"] : []))
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === skillDir) return { isDirectory: () => true }
					throw enoent()
				})
				mockFileExists.mockImplementation(async (file: string) => file === p(skillDir, "SKILL.md"))

				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["root-skill"])

				const ioError = Object.assign(new Error("i/o error"), { code: "EIO" })
				mockDirectoryExists.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) throw ioError
					return false
				})
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["root-skill"])

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
				mockRealpath.mockRejectedValue(ioError)
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual(["root-skill"])

				// The root is really gone now, so a pass that reads it drops the skill
				mockDirectoryExists.mockResolvedValue(false)
				await skillsManager.discoverSkills()
				expect(skillNames()).toEqual([])
				consoleErrorSpy.mockRestore()
			})

			it("should drop a deleted skill while an unrelated entry fails persistently", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				await skillsManager.discoverSkills()

				containerReadError = Object.assign(new Error("permission denied"), { code: "EACCES" })
				mockRm.mockImplementation(async () => {
					rootEntries = ["shared"]
				})
				await skillsManager.deleteSkill("direct-skill", "global")

				expect(skillNames()).toEqual(["shared-skill"])
				consoleErrorSpy.mockRestore()
			})

			it("should keep the published skills visible while a pass is running", async () => {
				await skillsManager.discoverSkills()

				let releaseScan: () => void = () => {}
				const scanBlocked = new Promise<void>((resolve) => {
					releaseScan = resolve
				})
				let blocked = false
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) {
						blocked = true
						await scanBlocked
						return []
					}
					return []
				})

				const run = skillsManager.discoverSkills()
				await vi.waitFor(() => expect(blocked).toBe(true))
				expect(skillNames()).toEqual(["direct-skill", "shared-skill"])

				releaseScan()
				await run
				expect(skillNames()).toEqual([])
			})

			it("should not publish a pass that finishes after dispose", async () => {
				let releaseScan: () => void = () => {}
				const scanBlocked = new Promise<void>((resolve) => {
					releaseScan = resolve
				})
				let blocked = false
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) {
						blocked = true
						await scanBlocked
						return rootEntries
					}
					return dir === SHARED_DIR ? ["shared-skill"] : []
				})

				const run = skillsManager.discoverSkills()
				await vi.waitFor(() => expect(blocked).toBe(true))
				await skillsManager.dispose()
				releaseScan()
				await run

				expect(skillsManager.getAllSkills()).toEqual([])
			})
		})

		describe("container watchers", () => {
			const containerEntry = p(globalSkillsDir, "shared")

			beforeEach(() => {
				// Watchers are disabled under NODE_ENV=test
				vi.stubEnv("NODE_ENV", "development")

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) =>
					pathArg === containerEntry ? SHARED_DIR : pathArg,
				)
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === containerEntry) return { isDirectory: () => true }
					throw enoent()
				})
				mockSymlinks(containerEntry)
				mockFileExists.mockResolvedValue(false)
			})

			afterEach(() => {
				vi.unstubAllEnvs()
			})

			const containerWatcherCalls = () =>
				vi.mocked(vscode.RelativePattern).mock.calls.filter((call) => call[0] === SHARED_DIR)

			it("should watch a discovered container's real path once and dispose it when the container is gone", async () => {
				let linked = true
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) return linked ? ["shared"] : []
					return []
				})

				await skillsManager.discoverSkills()
				await skillsManager.discoverSkills()

				expect(containerWatcherCalls()).toEqual([[SHARED_DIR, "{*,*/SKILL.md}"]])
				const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
				const watcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex((call) => call[0] === SHARED_DIR)
				const watcher = createWatcher.mock.results[watcherIndex].value as { dispose: ReturnType<typeof vi.fn> }
				expect(watcher.dispose).not.toHaveBeenCalled()

				linked = false
				await skillsManager.discoverSkills()

				expect(watcher.dispose).toHaveBeenCalledTimes(1)
			})

			it("should keep a container watcher when a later pass can't read the tree", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				let readError: Error | undefined
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir !== globalSkillsDir) return []
					if (readError) throw readError
					return ["shared"]
				})

				await skillsManager.discoverSkills()
				const watcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex((call) => call[0] === SHARED_DIR)
				const watcher = vi.mocked(vscode.workspace.createFileSystemWatcher).mock.results[watcherIndex]
					.value as { dispose: ReturnType<typeof vi.fn> }

				// A transient error hides the container, so its watcher must survive
				readError = Object.assign(new Error("i/o error"), { code: "EIO" })
				await skillsManager.discoverSkills()
				expect(watcher.dispose).not.toHaveBeenCalled()

				// The root is really gone now, so the watcher is disposed
				readError = Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				await skillsManager.discoverSkills()
				expect(watcher.dispose).toHaveBeenCalledTimes(1)
				consoleErrorSpy.mockRestore()
			})

			it("should keep a container's skills and watcher when checking for the symlink fails unexpectedly", async () => {
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
				const sharedSkillDir = p(SHARED_DIR, "shared-skill")
				const sharedSkillMd = p(sharedSkillDir, "SKILL.md")
				mockReaddir.mockImplementation(async (dir: string) => {
					if (dir === globalSkillsDir) return ["shared"]
					if (dir === SHARED_DIR) return ["shared-skill"]
					return []
				})
				mockStat.mockImplementation(async (pathArg: string) => {
					if ([containerEntry, sharedSkillDir].includes(pathArg)) return { isDirectory: () => true }
					throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				})
				mockFileExists.mockImplementation(async (file: string) => file === sharedSkillMd)
				mockReadFile.mockResolvedValue(`---\nname: shared-skill\ndescription: Shared skill\n---\nInstructions`)

				await skillsManager.discoverSkills()
				expect(skillsManager.getAllSkills().map((s) => s.name)).toEqual(["shared-skill"])
				const watcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex((call) => call[0] === SHARED_DIR)
				const watcher = vi.mocked(vscode.workspace.createFileSystemWatcher).mock.results[watcherIndex]
					.value as { dispose: ReturnType<typeof vi.fn> }

				// A transient lstat error hides that the entry is a container
				mockLstat.mockRejectedValue(Object.assign(new Error("i/o error"), { code: "EIO" }))
				await skillsManager.discoverSkills()
				expect(skillsManager.getAllSkills().map((s) => s.name)).toEqual(["shared-skill"])
				expect(watcher.dispose).not.toHaveBeenCalled()

				// The entry is really gone now, so a complete pass drops the skill and the watcher
				mockLstat.mockRejectedValue(Object.assign(new Error("no such file or directory"), { code: "ENOENT" }))
				await skillsManager.discoverSkills()
				expect(skillsManager.getAllSkills()).toEqual([])
				expect(watcher.dispose).toHaveBeenCalledTimes(1)
				consoleErrorSpy.mockRestore()
			})

			it("should not rediscover skills for events on hidden staging or trash paths", async () => {
				mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["shared"] : []))
				await skillsManager.discoverSkills()

				const watcherIndex = vi
					.mocked(vscode.RelativePattern)
					.mock.calls.findIndex((call) => call[0] === SHARED_DIR)
				const watcher = vi.mocked(vscode.workspace.createFileSystemWatcher).mock.results[watcherIndex]
					.value as { onDidCreate: ReturnType<typeof vi.fn> }
				const onCreate = watcher.onDidCreate.mock.calls[0][0] as (uri: { fsPath: string }) => Promise<void>
				const discoverSpy = vi.spyOn(skillsManager, "discoverSkills")

				await onCreate({ fsPath: p(SHARED_DIR, ".my-skill.moving-1-2-abc") })
				await onCreate({ fsPath: p(SHARED_DIR, ".my-skill.removing-1-2-abc", "SKILL.md") })
				expect(discoverSpy).not.toHaveBeenCalled()

				await onCreate({ fsPath: p(SHARED_DIR, "my-skill", "SKILL.md") })
				expect(discoverSpy).toHaveBeenCalledTimes(1)
			})

			it("should dispose container watchers on dispose", async () => {
				mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["shared"] : []))

				await skillsManager.discoverSkills()
				const watcher = vi.mocked(vscode.workspace.createFileSystemWatcher).mock.results[0].value as {
					dispose: ReturnType<typeof vi.fn>
				}

				await skillsManager.dispose()

				expect(watcher.dispose).toHaveBeenCalledTimes(1)
			})
		})

		it("should discover skills from global .agents directory", async () => {
			const agentSkillDir = p(globalAgentsSkillsDir, "agent-skill")
			const agentSkillMd = p(agentSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsDir) {
					return ["agent-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentSkillMd) {
					return `---
name: agent-skill
description: A skill from .agents directory shared across AI coding tools
---

# Agent Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("agent-skill")
			expect(skills[0].description).toBe("A skill from .agents directory shared across AI coding tools")
			expect(skills[0].source).toBe("global")
		})

		it("should discover skills from project .agents directory", async () => {
			const projectAgentSkillDir = p(projectAgentsSkillsDir, "project-agent-skill")
			const projectAgentSkillMd = p(projectAgentSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === projectAgentsSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === projectAgentsSkillsDir) {
					return ["project-agent-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === projectAgentSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === projectAgentSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === projectAgentSkillMd) {
					return `---
name: project-agent-skill
description: A project-level skill from .agents directory
---

# Project Agent Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("project-agent-skill")
			expect(skills[0].source).toBe("project")
		})

		it("should prioritize .roo skills over .agents skills with same name", async () => {
			const agentSkillDir = p(globalAgentsSkillsDir, "common-skill")
			const agentSkillMd = p(agentSkillDir, "SKILL.md")
			const rooSkillDir = p(globalSkillsDir, "common-skill")
			const rooSkillMd = p(rooSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsDir || dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsDir || dir === globalSkillsDir) {
					return ["common-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentSkillDir || pathArg === rooSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentSkillMd || file === rooSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentSkillMd) {
					return `---
name: common-skill
description: Agent version (should be overridden)
---

# Agent Common Skill`
				}
				if (file === rooSkillMd) {
					return `---
name: common-skill
description: Roo version (should take priority)
---

# Roo Common Skill`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const commonSkill = skills.find((s) => s.name === "common-skill")
			expect(commonSkill).toBeDefined()
			// .roo should override .agents
			expect(commonSkill?.description).toBe("Roo version (should take priority)")
		})

		it("should discover mode-specific skills from .agents directory", async () => {
			const agentCodeSkillDir = p(globalAgentsSkillsCodeDir, "agent-code-skill")
			const agentCodeSkillMd = p(agentCodeSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalAgentsSkillsCodeDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalAgentsSkillsCodeDir) {
					return ["agent-code-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentCodeSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === agentCodeSkillMd
			})

			mockReadFile.mockImplementation(async (file: string) => {
				if (file === agentCodeSkillMd) {
					return `---
name: agent-code-skill
description: A code mode skill from .agents directory
---

# Agent Code Skill

Instructions here...`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("agent-code-skill")
			expect(skills[0].mode).toBe("code")
		})
	})

	describe("getSkillsForMode", () => {
		it("should return skills filtered by mode", async () => {
			const genericSkillDir = p(globalSkillsDir, "generic-skill")
			const codeSkillDir = p(globalSkillsCodeDir, "code-skill")

			// Setup skills for testing
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, globalSkillsCodeDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["generic-skill"]
				}
				if (dir === globalSkillsCodeDir) {
					return ["code-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === genericSkillDir || pathArg === codeSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockImplementation(async (file: string) => {
				if (file.includes("generic-skill")) {
					return `---
name: generic-skill
description: Generic skill
---
Instructions`
				}
				if (file.includes("code-skill")) {
					return `---
name: code-skill
description: Code skill
---
Instructions`
				}
				throw new Error("File not found")
			})

			await skillsManager.discoverSkills()

			const codeSkills = skillsManager.getSkillsForMode("code")

			// Should include both generic and code-specific skills
			expect(codeSkills.length).toBe(2)
			expect(codeSkills.map((s) => s.name)).toContain("generic-skill")
			expect(codeSkills.map((s) => s.name)).toContain("code-skill")
		})

		it("should apply project > global override", async () => {
			const globalSharedSkillDir = p(globalSkillsDir, "shared-skill")
			const projectSharedSkillDir = p(projectSkillsDir, "shared-skill")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, projectSkillsDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["shared-skill"]
				}
				if (dir === projectSkillsDir) {
					return ["shared-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSharedSkillDir || pathArg === projectSharedSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: shared-skill
description: Shared skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const sharedSkill = skills.find((s) => s.name === "shared-skill")

			// Project skill should override global
			expect(sharedSkill?.source).toBe("project")
		})

		it("should apply mode-specific > generic override", async () => {
			const genericTestSkillDir = p(globalSkillsDir, "test-skill")
			const codeTestSkillDir = p(globalSkillsCodeDir, "test-skill")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return [globalSkillsDir, globalSkillsCodeDir].includes(dir)
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				if (dir === globalSkillsCodeDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === genericTestSkillDir || pathArg === codeTestSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: Test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getSkillsForMode("code")
			const testSkill = skills.find((s) => s.name === "test-skill")

			// Mode-specific should override generic
			expect(testSkill?.mode).toBe("code")
		})

		it("should not include mode-specific skills for other modes", async () => {
			const architectOnlyDir = p(globalSkillsArchitectDir, "architect-only")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsArchitectDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsArchitectDir) {
					return ["architect-only"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === architectOnlyDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockResolvedValue(true)

			mockReadFile.mockResolvedValue(`---
name: architect-only
description: Only for architect mode
---
Instructions`)

			await skillsManager.discoverSkills()

			const codeSkills = skillsManager.getSkillsForMode("code")
			const architectSkill = codeSkills.find((s) => s.name === "architect-only")

			expect(architectSkill).toBeUndefined()
		})
	})

	describe("getSkillContent", () => {
		it("should return full skill content", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			const skillContent = `---
name: test-skill
description: A test skill
---

# Test Skill

## Instructions

1. Do this
2. Do that`

			mockReadFile.mockResolvedValue(skillContent)

			await skillsManager.discoverSkills()

			const content = await skillsManager.getSkillContent("test-skill")

			expect(content).not.toBeNull()
			expect(content?.name).toBe("test-skill")
			expect(content?.instructions).toContain("# Test Skill")
			expect(content?.instructions).toContain("1. Do this")
		})

		it("should return null for non-existent skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			const content = await skillsManager.getSkillContent("non-existent")

			expect(content).toBeNull()
		})
	})

	describe("dispose", () => {
		it("should clean up resources", async () => {
			await skillsManager.dispose()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(0)
		})
	})

	describe("getSkillsMetadata", () => {
		it("should return all skills metadata", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const metadata = skillsManager.getSkillsMetadata()

			expect(metadata).toHaveLength(1)
			expect(metadata[0].name).toBe("test-skill")
			expect(metadata[0].description).toBe("A test skill")
		})
	})

	describe("getSkill", () => {
		it("should return a skill by name, source, and mode", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			const skill = skillsManager.getSkill("test-skill", "global")

			expect(skill).toBeDefined()
			expect(skill?.name).toBe("test-skill")
			expect(skill?.source).toBe("global")
		})

		it("should return undefined for non-existent skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			const skill = skillsManager.getSkill("non-existent", "global")

			expect(skill).toBeUndefined()
		})
	})

	describe("createSkill", () => {
		it("should create a new global skill", async () => {
			// Setup: no existing skills
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("new-skill", "global", "A new skill description")

			expect(createdPath).toBe(p(GLOBAL_ROO_DIR, "skills", "new-skill", "SKILL.md"))
			expect(mockMkdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "new-skill"), { recursive: true })
			expect(mockWriteFile).toHaveBeenCalled()

			// Verify the content written
			const writeCall = mockWriteFile.mock.calls[0]
			expect(writeCall[0]).toBe(p(GLOBAL_ROO_DIR, "skills", "new-skill", "SKILL.md"))
			expect(writeCall[1]).toContain("name: new-skill")
			expect(writeCall[1]).toContain("description: A new skill description")
		})

		it("should create a mode-specific skill with modeSlugs array", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("code-skill", "global", "A code skill", ["code"])

			// Skills are always created in the generic skills directory now; mode info is in frontmatter
			expect(createdPath).toBe(p(GLOBAL_ROO_DIR, "skills", "code-skill", "SKILL.md"))

			// Verify frontmatter contains modeSlugs
			const writeCall = mockWriteFile.mock.calls[0]
			expect(writeCall[1]).toContain("modeSlugs:")
			expect(writeCall[1]).toContain("- code")
		})

		it("round-trips the issue description and mode slugs through YAML frontmatter", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)
			const description = 'Triggers on: "TDD", "test-driven development"'

			await skillsManager.createSkill("tdd-skill", "global", description, ["code", "debug"])

			const generatedContent = mockWriteFile.mock.calls[0][1] as string
			const parsed = matter(generatedContent)
			expect(parsed.data).toEqual({
				name: "tdd-skill",
				description,
				modeSlugs: ["code", "debug"],
			})
			expect(parsed.content).toBe("\n# Tdd Skill\n\n## Instructions\n\nAdd your skill instructions here.\n")
		})

		it.each([
			["colon-space", "Use when: tests fail"],
			["quotes", "Use \"red-green-refactor\" and 'small steps'"],
			["hash", "Use tests # not comments"],
			["leading punctuation", "- Start from a failing test"],
			["multiline", "First line\nSecond line: with # and quotes"],
		])("preserves YAML-sensitive %s descriptions", async (_caseName, description) => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			await skillsManager.createSkill("yaml-sensitive", "global", description)

			const generatedContent = mockWriteFile.mock.calls[0][1] as string
			expect(matter(generatedContent).data.description).toBe(description)
		})

		it("should escape double quotes in the description so the created skill loads (issue #859)", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			// Deliberately longer than js-yaml's default 80-column fold width: without
			// lineWidth: -1 the serializer wraps this into a rolled scalar.
			const description =
				'Use when implementing features. Triggers on: "TDD", "test-driven development", "red-green-refactor" and "refactoring" workflows'
			const createdPath = await skillsManager.createSkill("test-skill", "global", description)

			// The written frontmatter must be valid YAML that round-trips the
			// description, with the raw value quoted instead of unescaped.
			const writtenContent = String(mockWriteFile.mock.calls[0][1])
			const parsed = matter(writtenContent)
			expect(parsed.data.name).toBe("test-skill")
			expect(parsed.data.description).toBe(description)
			expect(writtenContent).toContain(`description: '${description}'`)

			// Re-discovery loads the created skill instead of silently skipping it.
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["test-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === p(globalSkillsDir, "test-skill")) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === createdPath)
			mockReadFile.mockImplementation(async (file: string) =>
				file === createdPath ? writtenContent : Promise.reject(new Error("File not found")),
			)

			await skillsManager.discoverSkills()

			const skills = skillsManager.getAllSkills()
			expect(skills).toHaveLength(1)
			expect(skills[0].name).toBe("test-skill")
			expect(skills[0].description).toBe(description)
		})

		it("should quote descriptions that would otherwise parse as YAML non-strings", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			await skillsManager.createSkill("flag-skill", "global", "yes")

			const writtenContent = String(mockWriteFile.mock.calls[0][1])
			const parsed = matter(writtenContent)
			// Without quoting, js-yaml resolves "yes" to a boolean and the skill
			// is rejected with a misleading "missing required 'description' field".
			expect(typeof parsed.data.description).toBe("string")
			expect(parsed.data.description).toBe("yes")
		})
		it("should create a project skill", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("project-skill", "project", "A project skill")

			expect(createdPath).toBe(p(PROJECT_DIR, ".roo", "skills", "project-skill", "SKILL.md"))
		})

		it("should throw error for invalid skill name", async () => {
			await expect(skillsManager.createSkill("Invalid-Name", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name that is too long", async () => {
			const longName = "a".repeat(65)
			await expect(skillsManager.createSkill(longName, "global", "Description")).rejects.toThrow(
				"Skill name must be 1-64 characters",
			)
		})

		it("should throw error for skill name starting with hyphen", async () => {
			await expect(skillsManager.createSkill("-invalid", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name ending with hyphen", async () => {
			await expect(skillsManager.createSkill("invalid-", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for skill name with consecutive hyphens", async () => {
			await expect(skillsManager.createSkill("invalid--name", "global", "Description")).rejects.toThrow(
				"Skill name must be lowercase letters/numbers/hyphens only",
			)
		})

		it("should throw error for empty description", async () => {
			await expect(skillsManager.createSkill("valid-name", "global", "   ")).rejects.toThrow(
				"Skill description must be 1-1024 characters",
			)
		})

		it("should throw error for description that is too long", async () => {
			const longDesc = "d".repeat(1025)
			await expect(skillsManager.createSkill("valid-name", "global", longDesc)).rejects.toThrow(
				"Skill description must be 1-1024 characters",
			)
		})

		it("should throw error if skill already exists", async () => {
			mockFileExists.mockResolvedValue(true)

			await expect(skillsManager.createSkill("existing-skill", "global", "Description")).rejects.toThrow(
				"already exists",
			)
		})

		it("should allow creating a .roo skill when the duplicate lives in the lower-priority .agents root", async () => {
			const agentsSkillDir = p(globalAgentsSkillsDir, "my-skill")
			const agentsSkillMd = p(agentsSkillDir, "SKILL.md")
			const rooSkillMd = p(globalSkillsDir, "my-skill", "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalAgentsSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalAgentsSkillsDir ? ["my-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentsSkillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === agentsSkillMd)
			mockReadFile.mockResolvedValue(`---
name: my-skill
description: An agents skill
---
Instructions`)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkill("my-skill", "global")?.path).toBe(agentsSkillMd)

			const created = await skillsManager.createSkill("my-skill", "global", "Description")

			expect(created).toBe(rooSkillMd)
			expect(mockWriteFile).toHaveBeenCalledWith(rooSkillMd, expect.any(String), "utf-8")
		})
	})

	describe("skill diagnostics", () => {
		it("reports malformed YAML with location while retaining valid skills", async () => {
			const validSkillDir = p(globalSkillsDir, "valid-skill")
			const malformedSkillDir = p(globalSkillsDir, "malformed-skill")
			const validSkillPath = p(validSkillDir, "SKILL.md")
			const malformedSkillPath = p(malformedSkillDir, "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["valid-skill", "malformed-skill"] : [],
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) =>
				[validSkillPath, malformedSkillPath].includes(file),
			)
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === validSkillPath) {
					return "---\nname: valid-skill\ndescription: Still visible\n---\nValid instructions"
				}
				return '---\nname: malformed-skill\ndescription: Triggers on: "TDD"\n---\nBroken instructions'
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([
				expect.objectContaining({ name: "valid-skill", description: "Still visible" }),
			])
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				expect.objectContaining({
					path: malformedSkillPath,
					source: "global",
					message: expect.any(String),
					line: 3,
					column: expect.any(Number),
				}),
			])
		})

		it("serializes overlapping scans so an older scan cannot append stale diagnostics", async () => {
			const skillDir = p(globalSkillsDir, "flaky-skill")
			const skillPath = p(skillDir, "SKILL.md")
			const staleContent = `---
name: flaky-skill
description: "Broken "quote" frontmatter
---

Body.`
			const goodContent = `---
name: flaky-skill
description: Healthy after repair
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["flaky-skill"] : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)

			// What this row proves is queue-ordered publication: passes run in the order they
			// were requested, so a pass requested while an earlier pass is still reading runs
			// after that pass published, and the later pass' result is the one that survives.
			// The first read is parked to hold the earlier pass mid-request. Nothing about the
			// later pass is observable before the earlier one publishes - discoverSkills queues
			// a pass before it issues any filesystem call - so the queue at SkillsManager.ts:212
			// is what this row guards: removing it reddens the row, while running the two scans
			// one after the other leaves it green.
			let resolveFirstRead!: (content: string) => void
			const firstRead = new Promise<string>((resolve) => {
				resolveFirstRead = resolve
			})
			let reads = 0
			let publishedWhileQueued: ReturnType<typeof skillsManager.getSkillDiagnostics> = []
			mockReadFile.mockImplementation(async () => {
				reads += 1
				if (reads === 2) {
					// The pass that queued behind the stale one sees whatever the stale pass
					// already published; serialisation is what makes it the stale diagnostics.
					publishedWhileQueued = skillsManager.getSkillDiagnostics()
				}
				return reads === 1 ? firstRead : goodContent
			})

			const first = skillsManager.discoverSkills()
			const second = skillsManager.discoverSkills()
			// Release the parked read only once it is observably in flight, so a pass really is
			// queued behind it when it resolves; releasing it in the same tick as the two calls
			// above leaves nothing queued and the ordering asserted below was never contested.
			await vi.waitFor(() => expect(mockReadFile.mock.calls.length).toBe(1))
			resolveFirstRead(staleContent)
			await Promise.all([first, second])

			expect(publishedWhileQueued).toEqual([expect.objectContaining({ path: skillPath, source: "global" })])

			expect(skillsManager.getSkillsMetadata()).toEqual([
				expect.objectContaining({ name: "flaky-skill", description: "Healthy after repair" }),
			])
			expect(skillsManager.getSkillDiagnostics()).toEqual([])
		})

		it("does not expose a half-built snapshot to a reader while a scan is in progress", async () => {
			const stablePath = p(globalSkillsDir, "stable-skill", "SKILL.md")
			const slowPath = p(globalSkillsDir, "slow-skill", "SKILL.md")
			const stableContent = `---
name: stable-skill
description: Stable before the scan
---

Body.`
			const slowContent = `---
name: slow-skill
description: Loaded after the scan completes
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			// The second scan sees an extra skill, and that skill's read is parked, so
			// the reader runs while the scan is mid-flight. Committing incrementally
			// would let the reader see the scan after the clear but before the slow
			// skill was loaded.
			let entries = ["stable-skill"]
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? entries : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === stablePath || file === slowPath)
			let resolveSlowRead!: (content: string) => void
			const slowRead = new Promise<string>((resolve) => {
				resolveSlowRead = resolve
			})
			mockReadFile.mockImplementation(async (file: string) => (file === slowPath ? slowRead : stableContent))

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsMetadata()).toHaveLength(1)

			// Slow skill first: the reader runs after the scan started but before any of
			// its own skills were added, so an incremental commit would show an empty list.
			entries = ["slow-skill", "stable-skill"]
			const scan = skillsManager.discoverSkills()
			await vi.waitFor(() => expect(mockReadFile.mock.calls.map((c) => c[0])).toContain(slowPath))
			expect(skillsManager.getSkillsMetadata()).toHaveLength(1)
			expect(skillsManager.getSkillDiagnostics()).toEqual([])

			resolveSlowRead(slowContent)
			await scan

			expect(skillsManager.getSkillsMetadata()).toHaveLength(2)
		})
		it("does not hint at unescaped quotes when the parse error is on another line", async () => {
			const skillDir = p(globalSkillsDir, "hint-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["hint-skill"] : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			// The description is a valid single-quoted value that itself contains
			// double quotes; the YAML error is on the unclosed name line instead,
			// so the unescaped-quotes hint must not fire.
			mockReadFile.mockResolvedValue(`---
name: "unclosed
description: 'Triggers on "TDD" - valid quotes'
---

Body.`)

			const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

			try {
				await skillsManager.discoverSkills()

				const logged = consoleErrorSpy.mock.calls.map((call) => call.join(" "))
				expect(logged.some((line) => line.includes("unescaped double quotes"))).toBe(false)
				expect(skillsManager.getSkillDiagnostics()).toEqual([
					expect.objectContaining({ path: skillPath, source: "global", line: 4 }),
				])
			} finally {
				consoleErrorSpy.mockRestore()
			}
		})

		it("keeps reporting the same malformed skill on a re-scan (gray-matter cache must not swallow the error)", async () => {
			const skillDir = p(globalSkillsDir, "cached-bad-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["cached-bad-skill"] : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReadFile.mockResolvedValue(`---
name: cached-bad-skill
description: "Broken "quote" description
---

Body.`)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)

			// A re-scan of the identical (unchanged) content must keep reporting the
			// parse failure. gray-matter keeps a global content-keyed cache that it
			// populates before parsing, so without bypassing it the first throw is
			// cached with an empty data object and every later parse of the same
			// content silently returns that object instead of re-throwing - which
			// would resurface the misleading "missing required 'name' field" symptom
			// from issue #859.
			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)
			expect(skillsManager.getSkillDiagnostics()[0]).toEqual(
				expect.objectContaining({ path: skillPath, source: "global" }),
			)
		})

		it("records a diagnostic from a non-Error parse failure without location details", async () => {
			const skillDir = p(globalSkillsDir, "raw-error-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["raw-error-skill"] : []))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReadFile.mockResolvedValue(`---
name: raw-error-skill
description: Healthy
---

Body.`)
			// Script a parse failure that is a plain string (no YAML reason, no
			// mark, not an Error) so every defensive fallback in recordDiagnostic
			// is exercised.
			vi.mocked(matter).mockImplementationOnce(() => {
				throw "gray-matter exploded"
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				{
					path: skillPath,
					source: "global",
					message: "gray-matter exploded",
					line: undefined,
					column: undefined,
				},
			])
		})

		it("keeps a parse diagnostic when a later scan cannot read its skill's root", async () => {
			const skillDir = p(globalSkillsDir, "hidden-after-outage")
			const skillPath = p(skillDir, "SKILL.md")
			const malformed = `---
name: hidden-after-outage
description: Triggers on: "TDD"
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["hidden-after-outage"] : [],
			)
			mockReadFile.mockResolvedValue(malformed)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)

			// The next pass cannot read the root at all. The skill was never published,
			// so the parse diagnostic the earlier pass earned is the only thing the user
			// still knows about that folder; clearing it loses the warning while the
			// cause is still there (see row 4774087427).
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				}
				return []
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				expect.objectContaining({ path: skillPath, source: "global", line: 3 }),
			])
		})

		it("keeps only the diagnostic under the root that failed to read", async () => {
			const brokenDir = p(globalSkillsDir, "still-broken")
			const brokenPath = p(brokenDir, "SKILL.md")
			const repairedDir = p(globalAgentsSkillsDir, "repaired-skill")
			const repairedPath = p(repairedDir, "SKILL.md")
			const malformedFor = (name: string) => `---
name: ${name}
description: Triggers on: "TDD"
---

Body.`
			const repaired = `---
name: repaired-skill
description: Healthy after repair
---

Body.`

			mockDirectoryExists.mockImplementation(
				async (dir: string) => dir === globalSkillsDir || dir === globalAgentsSkillsDir,
			)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === brokenPath || file === repairedPath)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["still-broken"]
				if (dir === globalAgentsSkillsDir) return ["repaired-skill"]
				return []
			})
			mockReadFile.mockImplementation(async (file: string) =>
				file === repairedPath ? malformedFor("repaired-skill") : malformedFor("still-broken"),
			)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(2)

			// The second pass reads the .agents root and finds its skill repaired, so that
			// diagnostic has earned its release, while the .roo root cannot be read at all,
			// so its diagnostic must survive. A blanket keep and a blanket clear both fail
			// here, which is what makes this row the per-path half of the contract.
			mockReadFile.mockImplementation(async (file: string) =>
				file === repairedPath ? repaired : malformedFor("still-broken"),
			)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				}
				if (dir === globalAgentsSkillsDir) return ["repaired-skill"]
				return []
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([
				expect.objectContaining({ name: "repaired-skill", description: "Healthy after repair" }),
			])
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				expect.objectContaining({ path: brokenPath, source: "global" }),
			])
		})

		it("clears the retained diagnostic once a later scan reads the repaired skill", async () => {
			const skillDir = p(globalSkillsDir, "repaired-after-outage")
			const skillPath = p(skillDir, "SKILL.md")
			const malformed = `---
name: repaired-after-outage
description: Triggers on: "TDD"
---

Body.`
			const repaired = `---
name: repaired-after-outage
description: Healthy after repair
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["repaired-after-outage"] : [],
			)
			mockReadFile.mockResolvedValue(malformed)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)

			// An unreadable root keeps the diagnostic (the row above proves which roots
			// qualify); this is the other half: the retention is not permanent.
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				}
				return []
			})
			await skillsManager.discoverSkills()

			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["repaired-after-outage"] : [],
			)
			mockReadFile.mockResolvedValue(repaired)
			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([
				expect.objectContaining({ name: "repaired-after-outage", description: "Healthy after repair" }),
			])
			expect(skillsManager.getSkillDiagnostics()).toEqual([])
		})

		it("clears a retained diagnostic when another root reads the repaired file", async () => {
			// Both roots resolve to the same real directory. The .roo root finds the broken
			// file first, then becomes unreadable while the .agents root reads it repaired.
			const skillPath = p(SHARED_DIR, "repaired-skill", "SKILL.md")
			const malformed = `---
name: repaired-skill
description: Triggers on: "TDD"
---

Body.`
			const repaired = `---
name: repaired-skill
description: Healthy after repair
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => (value === globalSkillsDir ? SHARED_DIR : value))
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReaddir.mockImplementation(async (dir: string) => (dir === SHARED_DIR ? ["repaired-skill"] : []))
			mockReadFile.mockResolvedValue(malformed)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				expect.objectContaining({ path: skillPath, source: "global" }),
			])

			// The .roo root now throws a non-not-found error, so the directory it resolved
			// to a pass earlier joins the failed paths. The .agents root reaches that same
			// directory and reads the repaired file. The pass now knows the cause is gone,
			// so keeping the warning would show it for a skill that loads (row 4810290401).
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				}
				return dir === globalAgentsSkillsDir
			})
			mockRealpath.mockImplementation(async (value: string) =>
				value === globalAgentsSkillsDir ? SHARED_DIR : value,
			)
			mockReaddir.mockImplementation(async (dir: string) => (dir === SHARED_DIR ? ["repaired-skill"] : []))
			mockReadFile.mockResolvedValue(repaired)

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([
				expect.objectContaining({ name: "repaired-skill", description: "Healthy after repair" }),
			])
			expect(skillsManager.getSkillDiagnostics()).toEqual([])
		})
		it("keeps a parse diagnostic whose container target lies outside the failed root", async () => {
			// .roo/skills/shared -> /repo/skills, with one malformed SKILL.md inside. The
			// diagnostic is recorded under the target path, not under the skills root.
			const containerDir = p(globalSkillsDir, "shared")
			const repoSkillsDir = p("/repo", "skills")
			const skillDir = p(repoSkillsDir, "broken-in-container")
			const skillMd = p(skillDir, "SKILL.md")
			const malformed = `---
name: broken-in-container
description: Triggers on: "TDD"
---

Body.`

			mockDirectoryExists.mockImplementation(
				async (dir: string) => dir === globalSkillsDir || dir === containerDir,
			)
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === globalSkillsDir) return globalSkillsDir
				if (pathArg === containerDir) return repoSkillsDir
				return pathArg
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir) return { isDirectory: () => true }
				if (pathArg === skillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerDir)
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["shared"]
				if (dir === repoSkillsDir) return ["broken-in-container"]
				return []
			})
			mockReadFile.mockResolvedValue(malformed)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)

			// The next pass cannot read the skills root. The container is still kept, because
			// its link path sits under the failed root, so its target path becomes a kept
			// container. The diagnostic lives under that target, which sits under no failed
			// path, so retention must consult kept containers too, as the skill-retention
			// check right above already does (see row 4776975282).
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				}
				return []
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toEqual([
				expect.objectContaining({ path: skillMd, source: "global", line: 3 }),
			])
		})

		it("surfaces the exact YAML parser reason instead of the full error line", async () => {
			const skillDir = p(globalSkillsDir, "exact-reason-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["exact-reason-skill"] : [],
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReadFile.mockResolvedValue(
				'---\nname: exact-reason-skill\ndescription: Triggers on: "TDD"\n---\nBroken instructions',
			)

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillDiagnostics()).toEqual([
				{
					path: skillPath,
					source: "global",
					message:
						"incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line",
					line: 3,
					column: 25,
				},
			])
		})

		it("falls back to the first line of an Error message when no YAML reason is present", async () => {
			const skillDir = p(globalSkillsDir, "error-fallback-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["error-fallback-skill"] : [],
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReadFile.mockResolvedValue("---\nname: error-fallback-skill\ndescription: Healthy\n---\nBody.")
			vi.mocked(matter).mockImplementationOnce(() => {
				throw new Error("first line detail\nsecond line detail")
			})

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillDiagnostics()).toEqual([
				{
					path: skillPath,
					source: "global",
					message: "first line detail",
					line: undefined,
					column: undefined,
				},
			])
		})

		it("clears a parse diagnostic when the broken skill is deleted", async () => {
			const skillDir = p(globalSkillsDir, "deleted-broken-skill")
			const skillPath = p(skillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["deleted-broken-skill"] : [],
			)
			mockReadFile.mockResolvedValue(`---
name: deleted-broken-skill
description: Triggers on: "TDD"
---

Body.`)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkillDiagnostics()).toHaveLength(1)

			// The skill directory is deleted while the root remains readable: the file is
			// neither read in this pass nor under a failed path or kept container, so the
			// previous diagnostic must be dropped.
			mockReaddir.mockImplementation(async () => [])
			mockFileExists.mockImplementation(async () => false)

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillsMetadata()).toEqual([])
			expect(skillsManager.getSkillDiagnostics()).toEqual([])
		})

		it("deduplicates diagnostics when two skill roots resolve to the same folder", async () => {
			const skillPath = p(SHARED_DIR, "dup-broken-skill", "SKILL.md")

			mockDirectoryExists.mockImplementation(
				async (dir: string) => dir === globalAgentsSkillsDir || dir === globalSkillsDir,
			)
			mockRealpath.mockImplementation(async (value: string) =>
				value === globalAgentsSkillsDir || value === globalSkillsDir ? SHARED_DIR : value,
			)
			mockStat.mockResolvedValue({ isDirectory: () => true })
			mockFileExists.mockImplementation(async (file: string) => file === skillPath)
			mockReaddir.mockImplementation(async (dir: string) => (dir === SHARED_DIR ? ["dup-broken-skill"] : []))
			mockReadFile.mockResolvedValue(`---
name: dup-broken-skill
description: Triggers on: "TDD"
---

Body.`)

			await skillsManager.discoverSkills()

			expect(skillsManager.getSkillDiagnostics()).toEqual([
				{
					path: skillPath,
					source: "global",
					message:
						"incomplete explicit mapping pair; a key node is missed; or followed by a non-tabulated empty line",
					line: 3,
					column: 25,
				},
			])
		})
	})

	describe("deleteSkill", () => {
		it("should delete an existing skill", async () => {
			const testSkillDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(testSkillDir, "SKILL.md")

			// Setup: skill exists
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === testSkillMd
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockRm.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists
			expect(skillsManager.getSkill("test-skill", "global")).toBeDefined()

			// Delete the skill
			await skillsManager.deleteSkill("test-skill", "global")

			expect(mockRm).toHaveBeenCalledWith(testSkillDir, { recursive: true, force: true })
		})

		it("should throw error if skill does not exist", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			await expect(skillsManager.deleteSkill("non-existent", "global")).rejects.toThrow("not found")
		})

		it("should refuse to delete a skill from a symlinked container", async () => {
			const containerEntry = p(globalSkillsDir, "shared")
			const sharedSkillDir = p(SHARED_DIR, "my-skill")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) =>
				pathArg === containerEntry ? SHARED_DIR : pathArg,
			)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["shared"]
				if (dir === SHARED_DIR) return ["my-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerEntry || pathArg === sharedSkillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockSymlinks(containerEntry)
			mockFileExists.mockImplementation(async (file: string) => file === p(sharedSkillDir, "SKILL.md"))
			mockReadFile.mockResolvedValue(`---
name: my-skill
description: A shared skill
---
Instructions`)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkill("my-skill", "global")).toBeDefined()

			await expect(skillsManager.deleteSkill("my-skill", "global")).rejects.toThrow(
				"skills:errors.container_skill_read_only",
			)
			expect(mockRm).not.toHaveBeenCalled()

			// Changing its modes would rewrite the shared SKILL.md, so that is refused too
			await expect(skillsManager.updateSkillModes("my-skill", "global", ["code"])).rejects.toThrow(
				"skills:errors.container_skill_read_only",
			)
			expect(mockWriteFile).not.toHaveBeenCalled()
		})
	})

	describe("moveSkill", () => {
		it("should report an unreadable source root instead of 'not found'", async () => {
			const sourceDir = p(globalSkillsDir, "test-skill")
			const accessError = Object.assign(new Error("permission denied"), { code: "EACCES" })

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["test-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === p(sourceDir, "SKILL.md"))
			mockReadFile.mockResolvedValue(`---\nname: test-skill\ndescription: A test skill\n---\nInstructions`)

			await skillsManager.discoverSkills()
			mockRealpath.mockRejectedValue(accessError)

			await expect(skillsManager.moveSkill("test-skill", "global", undefined, "code")).rejects.toBe(accessError)
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("should move a skill from generic to mode-specific directory", async () => {
			const sourceDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ROO_DIR, "skills-code", "test-skill")
			const destSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")

			// Setup: skill exists in generic skills directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists
			expect(skillsManager.getSkill("test-skill", "global")).toBeDefined()

			// Move the skill to code mode
			await skillsManager.moveSkill("test-skill", "global", undefined, "code")

			expect(mockMkdir).toHaveBeenCalledWith(destSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should move a skill from one mode to another", async () => {
			const sourceSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ROO_DIR, "skills-architect", "test-skill")
			const destSkillsDir = p(GLOBAL_ROO_DIR, "skills-architect")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists with mode
			expect(skillsManager.getSkill("test-skill", "global", "code")).toBeDefined()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			expect(mockMkdir).toHaveBeenCalledWith(destSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should move a skill from mode-specific to generic directory", async () => {
			const sourceSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(globalSkillsDir, "test-skill")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Verify skill exists with mode
			expect(skillsManager.getSkill("test-skill", "global", "code")).toBeDefined()

			// Move the skill to generic (no mode)
			await skillsManager.moveSkill("test-skill", "global", "code", undefined)

			expect(mockMkdir).toHaveBeenCalledWith(globalSkillsDir, { recursive: true })
			expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
		})

		it("should not do anything when source and destination modes are the same", async () => {
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			const testSkillDir = p(globalSkillsDir, "test-skill")
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === testSkillDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				return file === p(testSkillDir, "SKILL.md")
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			// Try to move skill to the same mode (undefined -> undefined)
			await skillsManager.moveSkill("test-skill", "global", undefined, undefined)

			// Should not call rename
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("should throw error if skill does not exist", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])

			await skillsManager.discoverSkills()

			await expect(skillsManager.moveSkill("non-existent", "global", undefined, "code")).rejects.toThrow(
				"not found",
			)
		})

		it("should throw error if skill already exists at destination", async () => {
			const sourceDir = p(globalSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ROO_DIR, "skills-code", "test-skill")
			const destSkillMd = p(destDir, "SKILL.md")

			// Setup: skill exists in both locations
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === globalSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) {
					return ["test-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in both source and destination
				if (file === testSkillMd) return true
				if (file === destSkillMd) return true
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			await skillsManager.discoverSkills()

			await expect(skillsManager.moveSkill("test-skill", "global", undefined, "code")).rejects.toThrow(
				"already exists",
			)
		})

		it("should clean up empty source skills directory after moving", async () => {
			const sourceSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ROO_DIR, "skills-architect", "test-skill")

			// Setup: skill exists in code mode directory
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			// Track readdir calls - return skill for discovery, empty for cleanup check
			let readdirCallCount = 0
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					readdirCallCount++
					// First call is for discovery, return the skill
					// Second call is for cleanup check after move, return empty
					if (readdirCallCount === 1) {
						return ["test-skill"]
					}
					return []
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			// Verify empty directory was cleaned up
			expect(mockRmdir).toHaveBeenCalledWith(sourceSkillsDir)
		})

		it("should not clean up source skills directory if it still has other skills", async () => {
			const sourceSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const testSkillMd = p(sourceDir, "SKILL.md")
			const destDir = p(GLOBAL_ROO_DIR, "skills-architect", "test-skill")

			// Setup: skill exists in code mode directory along with another skill
			mockDirectoryExists.mockImplementation(async (dir: string) => {
				return dir === sourceSkillsDir
			})

			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)

			// Track readdir calls - return skill for discovery, non-empty for cleanup check
			let readdirCallCount = 0
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === sourceSkillsDir) {
					readdirCallCount++
					// First call is for discovery
					if (readdirCallCount === 1) {
						return ["test-skill", "another-skill"]
					}
					// Second call for cleanup - still has another skill
					return ["another-skill"]
				}
				return []
			})

			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === sourceDir || pathArg === p(sourceSkillsDir, "another-skill")) {
					return { isDirectory: () => true }
				}
				throw new Error("Not found")
			})

			mockFileExists.mockImplementation(async (file: string) => {
				// Skill exists in source
				if (file === testSkillMd) return true
				if (file === p(sourceSkillsDir, "another-skill", "SKILL.md")) return true
				// Skill does not exist in destination
				if (file === p(destDir, "SKILL.md")) return false
				return false
			})

			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)

			mockMkdir.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			// Move the skill to architect mode
			await skillsManager.moveSkill("test-skill", "global", "code", "architect")

			// Verify directory was NOT cleaned up (still has other skills)
			expect(mockRmdir).not.toHaveBeenCalled()
		})

		it("should refuse to move a skill from a symlinked container", async () => {
			const containerDir = p(globalSkillsDir, "repo")
			const nestedSkillDir = p(containerDir, "my-skill")
			const nestedSkillMd = p(nestedSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) => {
				if (dir === globalSkillsDir) return ["repo"]
				if (dir === containerDir) return ["my-skill"]
				return []
			})
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === containerDir || pathArg === nestedSkillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockSymlinks(containerDir)
			mockFileExists.mockImplementation(async (file: string) => file === nestedSkillMd)
			mockReadFile.mockResolvedValue(`---
name: my-skill
description: A container skill
---
Instructions`)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkill("my-skill", "global")?.path).toBe(nestedSkillMd)

			await expect(skillsManager.moveSkill("my-skill", "global", undefined, "code")).rejects.toThrow(
				"skills:errors.container_skill_read_only",
			)
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
			expect(mockCp).not.toHaveBeenCalled()
		})

		it("should refuse to move a skill that exists only under .agents", async () => {
			const agentsSkillDir = p(globalAgentsSkillsCodeDir, "test-skill")
			const agentsSkillMd = p(agentsSkillDir, "SKILL.md")

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalAgentsSkillsCodeDir)
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === p(GLOBAL_ROO_DIR, "skills-code")) {
					throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" })
				}
				return pathArg
			})
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalAgentsSkillsCodeDir ? ["test-skill"] : [],
			)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === agentsSkillDir) return { isDirectory: () => true }
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === agentsSkillMd)
			mockReadFile.mockResolvedValue(`---
name: test-skill
description: A shared agents skill
---
Instructions`)

			await skillsManager.discoverSkills()
			expect(skillsManager.getSkill("test-skill", "global", "code")?.path).toBe(agentsSkillMd)

			await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
				"not found",
			)
			expect(mockMkdir).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
			expect(mockCp).not.toHaveBeenCalled()
		})

		describe("cross-filesystem and cleanup safety", () => {
			const sourceSkillsDir = p(GLOBAL_ROO_DIR, "skills-code")
			const sourceDir = p(sourceSkillsDir, "test-skill")
			const destDir = p(GLOBAL_ROO_DIR, "skills-architect", "test-skill")

			const setupCodeSkill = () => {
				mockDirectoryExists.mockImplementation(async (dir: string) => dir === sourceSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => (dir === sourceSkillsDir ? ["test-skill"] : []))
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === sourceDir) return { isDirectory: () => true }
					throw enoent()
				})
				mockFileExists.mockImplementation(async (file: string) => file === p(sourceDir, "SKILL.md"))
				mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)
				mockMkdir.mockResolvedValue(undefined)
				mockRm.mockResolvedValue(undefined)
				mockRmdir.mockResolvedValue(undefined)
			}

			const exdevError = () => Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" })
			const enoentError = () => Object.assign(new Error("no such file or directory"), { code: "ENOENT" })

			// Direct rename from source to dest fails across devices; same-device renames succeed.
			const setupExdevRename = () => {
				mockRename.mockImplementation(async (from: string, to: string) => {
					if (from === sourceDir && to === destDir) {
						throw exdevError()
					}
				})
			}

			const getStagingDir = (): string => {
				const call = mockCp.mock.calls[0]
				expect(call).toBeDefined()
				return call[1] as string
			}

			// The hidden dir the source is renamed aside to before promoting the staging copy
			const getTrashDir = (): string => {
				const call = mockRename.mock.calls.find(([from, to]) => from === sourceDir && to !== destDir)
				expect(call).toBeDefined()
				return call![1] as string
			}

			it("should fall back to copy into a staging dir and promote it when rename fails with EXDEV", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())

				await skillsManager.discoverSkills()
				await skillsManager.moveSkill("test-skill", "global", "code", "architect")

				expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
				const stagingDir = getStagingDir()
				expect(stagingDir).not.toBe(destDir)
				expect(path.dirname(stagingDir)).toBe(path.dirname(destDir))
				expect(mockCp).toHaveBeenCalledWith(sourceDir, stagingDir, {
					recursive: true,
					errorOnExist: true,
					force: false,
					verbatimSymlinks: true,
				})
				const trashDir = getTrashDir()
				expect(path.dirname(trashDir)).toBe(path.dirname(sourceDir))
				expect(path.basename(trashDir).startsWith(".")).toBe(true)

				// The source is moved aside before the staging copy is promoted
				const renameTargets = mockRename.mock.calls.map(([, to]) => to)
				expect(renameTargets.indexOf(trashDir)).toBeLessThan(renameTargets.lastIndexOf(destDir))
				expect(mockRename).toHaveBeenLastCalledWith(stagingDir, destDir)

				expect(mockRm).toHaveBeenCalledWith(trashDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
			})

			it("should resolve and keep a single discoverable copy when deleting the old source fails after promotion", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())
				mockRm.mockImplementation(async (target: string) => {
					if (target !== getStagingDir()) {
						throw Object.assign(new Error("permission denied"), { code: "EACCES" })
					}
				})
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).resolves.toBe(
					undefined,
				)

				const trashDir = getTrashDir()
				expect(mockRename).toHaveBeenLastCalledWith(getStagingDir(), destDir)
				expect(mockRm).toHaveBeenCalledWith(trashDir, { recursive: true, force: true })
				// The original source path no longer holds the skill, so no duplicate remains
				expect(mockRename).not.toHaveBeenCalledWith(trashDir, sourceDir)
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					expect.stringContaining(trashDir),
					expect.objectContaining({ code: "EACCES" }),
				)
				consoleErrorSpy.mockRestore()
			})

			it("should restore the source when promoting the staging copy fails after moving the source aside", async () => {
				setupCodeSkill()
				mockRename.mockImplementation(async (from: string, to: string) => {
					if (from === sourceDir && to === destDir) {
						throw exdevError()
					}
					if (to === destDir) {
						throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" })
					}
				})
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"directory not empty",
				)

				const trashDir = getTrashDir()
				expect(mockRename).toHaveBeenCalledWith(trashDir, sourceDir)
				expect(mockRm).toHaveBeenCalledWith(getStagingDir(), { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(trashDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
			})

			it("should report where the skill was kept when restoring the moved-aside source fails", async () => {
				setupCodeSkill()
				mockRename.mockImplementation(async (from: string, to: string) => {
					if (from === sourceDir && to === destDir) {
						throw exdevError()
					}
					if (to === destDir) {
						throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" })
					}
					if (to === sourceDir) {
						throw Object.assign(new Error("permission denied"), { code: "EACCES" })
					}
				})
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())
				const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

				await skillsManager.discoverSkills()
				const error: unknown = await skillsManager.moveSkill("test-skill", "global", "code", "architect").then(
					() => undefined,
					(e: unknown) => e,
				)

				const trashDir = getTrashDir()
				expect(error).toBeInstanceOf(Error)
				const message = (error as Error).message
				// The user is told both the failure and where the original content now lives
				expect(message).toContain("directory not empty")
				expect(message).toContain(sourceDir)
				expect(message).toContain(trashDir)
				expect((error as Error).cause).toEqual(expect.objectContaining({ code: "ENOTEMPTY" }))

				expect(mockRename).toHaveBeenCalledWith(trashDir, sourceDir)
				// The trash dir holds the only copy of the skill and must be kept
				expect(mockRm).not.toHaveBeenCalledWith(trashDir, expect.anything())
				expect(mockRm).toHaveBeenCalledWith(getStagingDir(), { recursive: true, force: true })
				expect(consoleErrorSpy).toHaveBeenCalledWith(
					expect.stringContaining(trashDir),
					expect.objectContaining({ code: "EACCES" }),
				)
				consoleErrorSpy.mockRestore()
			})

			it("should abort without moving the source aside when the destination can't be inspected", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockResolvedValue(undefined)
				// Only the destination check fails with a non-ENOENT error; the source is a plain dir
				mockLstat.mockImplementation(async (pathArg: string) => {
					if (pathArg === destDir) {
						throw Object.assign(new Error("permission denied"), { code: "EACCES" })
					}
					if (pathArg === sourceDir) return { isSymbolicLink: () => false, isDirectory: () => true }
					throw enoentError()
				})

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"permission denied",
				)

				const stagingDir = getStagingDir()
				expect(mockLstat).toHaveBeenCalledWith(destDir)
				// An unknown destination state must not be treated as absent
				expect(mockRename).toHaveBeenCalledTimes(1)
				expect(mockRename).not.toHaveBeenCalledWith(stagingDir, destDir)
				expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
			})

			it("should not promote the staging copy when moving the source aside fails", async () => {
				setupCodeSkill()
				mockRename.mockImplementation(async (from: string, to: string) => {
					if (from === sourceDir && to === destDir) {
						throw exdevError()
					}
					if (from === sourceDir) {
						throw Object.assign(new Error("resource busy"), { code: "EBUSY" })
					}
				})
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"resource busy",
				)

				const stagingDir = getStagingDir()
				expect(mockRename).not.toHaveBeenCalledWith(stagingDir, destDir)
				expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
			})

			it("should not touch an existing destination directory when the EXDEV fallback finds it", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockResolvedValue(undefined)
				// destDir exists (e.g., contains unrelated files but no SKILL.md)
				mockLstat.mockResolvedValue({ isDirectory: () => true })

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"Destination already exists",
				)

				const stagingDir = getStagingDir()
				expect(mockRename).not.toHaveBeenCalledWith(stagingDir, destDir)
				expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
			})

			it("should clean up only the staging dir when promoting the copy fails", async () => {
				setupCodeSkill()
				mockRename.mockImplementation(async (from: string, to: string) => {
					if (from === sourceDir && to === destDir) {
						throw exdevError()
					}
					if (to === destDir) {
						throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" })
					}
				})
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"directory not empty",
				)

				const stagingDir = getStagingDir()
				expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
			})

			it("should not copy when rename succeeds on the same filesystem", async () => {
				setupCodeSkill()
				mockRename.mockResolvedValue(undefined)

				await skillsManager.discoverSkills()
				await skillsManager.moveSkill("test-skill", "global", "code", "architect")

				expect(mockCp).not.toHaveBeenCalled()
				expect(mockRm).not.toHaveBeenCalled()
			})

			it("should remove only the partial staging copy and keep the source when the EXDEV copy fails", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockRejectedValue(new Error("copy failed"))

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"copy failed",
				)

				const stagingDir = getStagingDir()
				expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
				expect(mockRm).not.toHaveBeenCalledWith(destDir, expect.anything())
				expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
			})

			// Directory entry for readdir({ withFileTypes: true })
			const dirent = (name: string, kind: "dir" | "link" | "file") => ({
				name,
				isDirectory: () => kind === "dir",
				isSymbolicLink: () => kind === "link",
			})

			// The link lives at <skill>/refs/shared, so these resolve outside the skill dir
			it.each([
				["a parent-relative link", "../../_shared/f"],
				["a link to the skill dir's parent", "../.."],
			])(
				"should fail while the source still exists when the copy has %s escaping the skill",
				async (_label, target) => {
					setupCodeSkill()
					setupExdevRename()
					mockCp.mockResolvedValue(undefined)
					mockLstat.mockRejectedValue(enoentError())
					mockReaddir.mockImplementation(async (dir: string, options?: { withFileTypes?: boolean }) => {
						if (!options?.withFileTypes) return dir === sourceSkillsDir ? ["test-skill"] : []
						if (dir === getStagingDir()) return [dirent("refs", "dir"), dirent("SKILL.md", "file")]
						if (dir === p(getStagingDir(), "refs")) return [dirent("shared", "link")]
						return []
					})
					mockReadlink.mockResolvedValue(target)

					await skillsManager.discoverSkills()
					await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
						"skills:errors.symlink_escapes_skill",
					)

					const stagingDir = getStagingDir()
					expect(mockReadlink).toHaveBeenCalledWith(p(stagingDir, "refs", "shared"))
					// The source is never moved aside and the staging copy is removed
					expect(mockRename).toHaveBeenCalledTimes(1)
					expect(mockRename).not.toHaveBeenCalledWith(stagingDir, destDir)
					expect(mockRm).toHaveBeenCalledWith(stagingDir, { recursive: true, force: true })
					expect(mockRm).not.toHaveBeenCalledWith(sourceDir, expect.anything())
				},
			)

			it("should allow relative links that stay inside the skill and absolute links", async () => {
				setupCodeSkill()
				setupExdevRename()
				mockCp.mockResolvedValue(undefined)
				mockLstat.mockRejectedValue(enoentError())
				mockReaddir.mockImplementation(async (dir: string, options?: { withFileTypes?: boolean }) => {
					if (!options?.withFileTypes) return dir === sourceSkillsDir ? ["test-skill"] : []
					if (dir === getStagingDir()) return [dirent("docs", "dir"), dirent("abs", "link")]
					if (dir === p(getStagingDir(), "docs")) return [dirent("inner", "link")]
					return []
				})
				mockReadlink.mockImplementation(async (link: string) =>
					link.endsWith("abs") ? p(SHARED_DIR, "f") : p("..", "SKILL.md"),
				)

				await skillsManager.discoverSkills()
				await skillsManager.moveSkill("test-skill", "global", "code", "architect")

				expect(mockReadlink).toHaveBeenCalledTimes(2)
				expect(mockRename).toHaveBeenLastCalledWith(getStagingDir(), destDir)
			})

			it("should rethrow non-EXDEV rename errors without copying", async () => {
				setupCodeSkill()
				mockRename.mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }))

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toThrow(
					"permission denied",
				)

				expect(mockCp).not.toHaveBeenCalled()
			})

			it("should move a direct skill that is itself a relative symlink without dangling it", async () => {
				// .roo/skills-code/test-skill -> ../../shared/test-skill
				const linkTarget = p("..", "..", "shared", "test-skill")
				const resolvedTarget = path.resolve(path.dirname(sourceDir), linkTarget)

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === sourceSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => (dir === sourceSkillsDir ? ["test-skill"] : []))
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === sourceDir) return { isDirectory: () => true }
					throw enoent()
				})
				// The skill directory itself is a relative symlink
				mockSymlinks(sourceDir)
				mockFileExists.mockImplementation(async (file: string) => file === p(sourceDir, "SKILL.md"))
				mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)
				mockMkdir.mockResolvedValue(undefined)
				mockRmdir.mockResolvedValue(undefined)
				setupExdevRename()
				mockReadlink.mockResolvedValue(linkTarget)
				mockSymlink.mockResolvedValue(undefined)
				mockUnlink.mockResolvedValue(undefined)

				await skillsManager.discoverSkills()
				await skillsManager.moveSkill("test-skill", "global", "code", "architect")

				// The link is recreated at the destination pointing at the same target and the old
				// link is removed. The tree is never copied, so no dangling link is promoted.
				expect(mockCp).not.toHaveBeenCalled()
				expect(mockSymlink).toHaveBeenCalledWith(resolvedTarget, destDir, "dir")
				expect(mockUnlink).toHaveBeenCalledWith(sourceDir)
				expect(mockRename).toHaveBeenCalledTimes(1)
				expect(mockRename).toHaveBeenCalledWith(sourceDir, destDir)
			})

			it("should remove the destination link when unlinking the source link fails", async () => {
				// .roo/skills-code/test-skill -> ../../shared/test-skill
				const linkTarget = p("..", "..", "shared", "test-skill")
				const resolvedTarget = path.resolve(path.dirname(sourceDir), linkTarget)
				const unlinkError = Object.assign(new Error("permission denied"), { code: "EACCES" })

				mockDirectoryExists.mockImplementation(async (dir: string) => dir === sourceSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
				mockReaddir.mockImplementation(async (dir: string) => (dir === sourceSkillsDir ? ["test-skill"] : []))
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === sourceDir) return { isDirectory: () => true }
					throw enoent()
				})
				mockSymlinks(sourceDir)
				mockFileExists.mockImplementation(async (file: string) => file === p(sourceDir, "SKILL.md"))
				mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)
				mockMkdir.mockResolvedValue(undefined)
				mockRmdir.mockResolvedValue(undefined)
				setupExdevRename()
				mockReadlink.mockResolvedValue(linkTarget)
				mockSymlink.mockResolvedValue(undefined)
				mockUnlink.mockImplementation(async (target: string) => {
					if (target === sourceDir) throw unlinkError
				})

				await skillsManager.discoverSkills()
				await expect(skillsManager.moveSkill("test-skill", "global", "code", "architect")).rejects.toBe(
					unlinkError,
				)

				// The destination link is rolled back so the skill is never linked at both locations
				expect(mockSymlink).toHaveBeenCalledWith(resolvedTarget, destDir, "dir")
				expect(mockUnlink).toHaveBeenCalledWith(sourceDir)
				expect(mockUnlink).toHaveBeenCalledWith(destDir)
			})

			it("should not remove a symlinked skills directory after moving its last skill out", async () => {
				// skills-code -> /shared/skills
				const sharedSkillDir = p(SHARED_DIR, "test-skill")
				mockDirectoryExists.mockImplementation(async (dir: string) => dir === sourceSkillsDir)
				mockRealpath.mockImplementation(async (pathArg: string) =>
					pathArg === sourceSkillsDir ? SHARED_DIR : pathArg,
				)
				let discovering = true
				mockReaddir.mockImplementation(async (dir: string) =>
					dir === SHARED_DIR && discovering ? ["test-skill"] : [],
				)
				mockStat.mockImplementation(async (pathArg: string) => {
					if (pathArg === sharedSkillDir) return { isDirectory: () => true }
					throw enoent()
				})
				mockSymlinks(sourceSkillsDir)
				mockFileExists.mockImplementation(async (file: string) => file === p(sharedSkillDir, "SKILL.md"))
				mockReadFile.mockResolvedValue(`---
name: test-skill
description: A test skill
---
Instructions`)
				mockMkdir.mockResolvedValue(undefined)
				mockRename.mockResolvedValue(undefined)
				mockRmdir.mockResolvedValue(undefined)

				await skillsManager.discoverSkills()
				discovering = false
				await skillsManager.moveSkill("test-skill", "global", "code", "architect")

				expect(mockRename).toHaveBeenCalledWith(sharedSkillDir, destDir)
				expect(mockRmdir).not.toHaveBeenCalled()
			})
		})
	})
})

describe("skillsTestHarness platform branches", () => {
	// The harness computes its constants once, at import time, from process.platform, so the branch
	// the importing runner never takes is only exercisable by re-importing the module with that
	// platform value installed. Both sides are asserted so the patch coverage lands whichever runner
	// computes the report, and the module registry is reset back afterwards for the tests above.
	const harnessUnderPlatform = async (platform: NodeJS.Platform) => {
		const original = Object.getOwnPropertyDescriptor(process, "platform")
		Object.defineProperty(process, "platform", { value: platform, configurable: true, writable: true })
		vi.resetModules()
		try {
			return await import("./skillsTestHarness")
		} finally {
			if (original) {
				Object.defineProperty(process, "platform", original)
			}
			vi.resetModules()
		}
	}

	it("takes the win32 branch of each path constant", async () => {
		const harness = await harnessUnderPlatform("win32")
		expect(harness.HOME_DIR).toBe("C:\\Users\\testuser")
		expect(harness.PROJECT_DIR).toBe("C:\\test\\project")
		expect(harness.SHARED_DIR).toBe("C:\\shared\\skills")
		expect(harness.GLOBAL_ROO_DIR).toBe(path.join("C:\\Users\\testuser", ".roo"))
		expect(harness.GLOBAL_AGENTS_DIR).toBe(path.join("C:\\Users\\testuser", ".agents"))
		expect(harness.p("skills", "code")).toBe(path.join("skills", "code"))
		expect(harness.enoent().code).toBe("ENOENT")
	})

	it("takes the posix branch of each path constant", async () => {
		const harness = await harnessUnderPlatform("linux")
		expect(harness.HOME_DIR).toBe("/home/user")
		expect(harness.PROJECT_DIR).toBe("/test/project")
		expect(harness.SHARED_DIR).toBe("/shared/skills")
		expect(harness.GLOBAL_ROO_DIR).toBe(path.join("/home/user", ".roo"))
		expect(harness.GLOBAL_AGENTS_DIR).toBe(path.join("/home/user", ".agents"))
		expect(harness.p("skills", "code")).toBe(path.join("skills", "code"))
		expect(harness.enoent().code).toBe("ENOENT")
		expect(harness.enoent().message).toBe("ENOENT: no such file or directory")
	})
})
