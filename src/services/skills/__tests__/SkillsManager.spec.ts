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
	mockChmod,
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
	mockChmod: vi.fn(),
}))

import {
	eacces,
	enoent,
	GLOBAL_AGENTS_DIR,
	GLOBAL_ROO_DIR,
	HOME_DIR,
	p,
	PROJECT_DIR,
	SHARED_DIR,
} from "./skillsTestHarness"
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
		chmod: mockChmod,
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
	chmod: mockChmod,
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
			"skills:errors.outside_skills_root": `Refusing to update SKILL.md outside the ${params?.source} skills directories: ${params?.path}`,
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
			// The publish is atomic: the payload is staged as .SKILL.md.<time>.<rand>.tmp in the
			// skill's own directory and renamed over SKILL.md, so the write assertion names the
			// staged file and the rename names the target. main's landed row asserted the direct
			// fs.writeFile(skill.path, content, "utf-8") that this branch replaced.
			expect(mockWriteFile).toHaveBeenCalledTimes(1)
			const staged = String(mockWriteFile.mock.calls[0][0])
			expect(staged).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockRename).toHaveBeenCalledWith(staged, p(skillDir, "SKILL.md"))
			expect(mockWriteFile.mock.calls[0][2]).toMatchObject({ encoding: "utf-8", flag: "wx" })
			expect(String(mockWriteFile.mock.calls[0][1])).toContain(instructions)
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
			// The publish is atomic: the payload is staged as .SKILL.md.<time>.<rand>.tmp in the
			// skill's own directory and renamed over SKILL.md. The write assertion names the staged
			// file, the rename assertion names the target, and the content assertion is kept because
			// the modes are the point of the call.
			expect(mockWriteFile).toHaveBeenCalledTimes(1)
			const staged = String(mockWriteFile.mock.calls[0][0])
			expect(staged).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockWriteFile.mock.calls[0][2]).toMatchObject({ encoding: "utf-8", flag: "wx" })
			expect(String(mockWriteFile.mock.calls[0][1])).toContain("modeSlugs:")
			expect(mockRename).toHaveBeenCalledWith(staged, p(projectSkillsDir, "example", "SKILL.md"))
		},
	)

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

				// The structured diagnostic captures the parse failure location.
				const diagnostics = skillsManager.getSkillDiagnostics()
				expect(diagnostics).toHaveLength(1)
				expect(diagnostics[0].path).toBe(badSkillMd)
				expect(diagnostics[0].source).toBe("global")
				expect(typeof diagnostics[0].message).toBe("string")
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

			// Longer than js-yaml's default 80-column fold width: createSkill must
			// write it as a single description line, not a folded scalar.
			const description =
				'Use when implementing features. Triggers on: "TDD", "test-driven development" and "refactoring" workflows'

			const createdPath = await skillsManager.createSkill("new-skill", "global", description)

			expect(createdPath).toBe(p(GLOBAL_ROO_DIR, "skills", "new-skill", "SKILL.md"))
			expect(mockMkdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "new-skill"), { recursive: true })
			expect(mockWriteFile).toHaveBeenCalled()

			// Verify the content written
			const writeCall = mockWriteFile.mock.calls[0]
			expect(String(writeCall[0])).toMatch(/[/\\]new-skill[/\\]\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockRename).toHaveBeenCalledWith(writeCall[0], p(GLOBAL_ROO_DIR, "skills", "new-skill", "SKILL.md"))
			const written = String(writeCall[1])
			expect(written).toContain("name: new-skill")
			const descriptionLine = written.split("\n").find((line) => line.startsWith("description:"))
			// Long descriptions are quoted (js-yaml quotes strings containing quotes).
			expect(descriptionLine).toBe(`description: '${description}'`)
			expect(written).not.toContain("> ")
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

		it("cleans the temp file and the newly created skill directory when persistence fails", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			const createdDir = p(GLOBAL_ROO_DIR, "skills", "failing-skill")
			mockMkdir.mockResolvedValue(createdDir)
			mockWriteFile.mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))
			mockUnlink.mockResolvedValue(undefined)
			mockRm.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await expect(skillsManager.createSkill("failing-skill", "global", "Description")).rejects.toThrow("ENOSPC")

			// The partially written temp file is removed and the directory this call created is
			// removed only while empty (rmdir, never a recursive rm that could take ancestors
			// reported by mkdir(recursive) with unrelated skills); the original persistence
			// error is what the caller sees.
			expect(mockUnlink).toHaveBeenCalledWith(expect.stringMatching(/\.SKILL\.md\.[^/\\]+\.tmp$/))
			expect(mockRmdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "failing-skill"))
			expect(mockRm).not.toHaveBeenCalled()
		})

		it("leaves a non-empty skill directory alone when the empty-only removal fails", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills", "busy-skill"))
			mockWriteFile.mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))
			mockUnlink.mockResolvedValue(undefined)
			mockRmdir.mockRejectedValueOnce(Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" }))

			// A failed cleanup (the temp file survived, another skill appeared, ...) must not
			// mask or replace the persistence failure.
			await expect(skillsManager.createSkill("busy-skill", "global", "Description")).rejects.toThrow("ENOSPC")
			expect(mockRmdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "busy-skill"))
			expect(mockRm).not.toHaveBeenCalled()
		})

		it("never recursively removes an ancestor reported by recursive mkdir", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			// mkdir(recursive) reports the first ancestor it created; removing that value
			// recursively could take the sibling skill directories under it with it.
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills"))
			mockWriteFile.mockRejectedValueOnce(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))
			mockUnlink.mockResolvedValue(undefined)
			mockRm.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await expect(skillsManager.createSkill("isolated-skill", "global", "Description")).rejects.toThrow("ENOSPC")

			// Only this skill's directory is considered, and only for an empty-only removal.
			expect(mockRmdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "isolated-skill"))
			expect(mockRm).not.toHaveBeenCalled()
		})

		it("preserves an existing file when exclusive staging fails because the name exists", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills", "exists"))
			const existsError = Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" })
			mockWriteFile.mockRejectedValueOnce(existsError)
			mockUnlink.mockResolvedValue(undefined)

			await expect(skillsManager.createSkill("exists", "global", "Description")).rejects.toBe(existsError)

			// wx failed before this write owned the path: the existing file must not be unlinked.
			expect(mockUnlink).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
			expect(skillsManager["activeTempFiles"].size).toBe(0)
		})

		it("removes the temp file and rethrows the original error when the create rename fails", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills", "rename-fails"))
			mockWriteFile.mockResolvedValue(undefined)
			const renameError = Object.assign(new Error("EEXIST: rename failed"), { code: "EEXIST" })
			mockRename.mockRejectedValueOnce(renameError)
			mockUnlink.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)

			await expect(skillsManager.createSkill("rename-fails", "global", "Description")).rejects.toBe(renameError)

			const temporaryPath = String(mockWriteFile.mock.calls[0][0])
			expect(temporaryPath).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockUnlink).toHaveBeenCalledWith(temporaryPath)
			// The half-created skill directory goes as well: rmdir (not rm) so only the empty
			// directory this call introduced is removed, and no recursive removal is reached.
			expect(mockRmdir).toHaveBeenCalledWith(p(GLOBAL_ROO_DIR, "skills", "rename-fails"))
			expect(mockRm).not.toHaveBeenCalled()
			expect(skillsManager["activeTempFiles"].size).toBe(0)
		})

		it("does not remove a pre-existing skill directory when persistence fails", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (p: string) => p)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			// mkdir resolves undefined when the directory already existed: it is not ours to remove.
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockRejectedValueOnce(new Error("EACCES"))
			mockUnlink.mockResolvedValue(undefined)
			mockRm.mockResolvedValue(undefined)

			await expect(skillsManager.createSkill("owned-skill", "global", "Description")).rejects.toThrow("EACCES")

			expect(mockRm).not.toHaveBeenCalled()
			expect(mockRmdir).not.toHaveBeenCalled()
			expect(mockUnlink).toHaveBeenCalledWith(expect.stringMatching(/\.SKILL\.md\.[^/\\]+\.tmp$/))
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

		it("should rewrite modeSlugs via gray-matter serialization without reflowing the description", async () => {
			const skillDir = p(globalSkillsDir, "modes-skill")
			const skillMd = p(skillDir, "SKILL.md")
			const description = 'Use when implementing features. Triggers on: "TDD", "test-driven development"'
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
			// The rewrite lands through the same atomic temp+rename path as createSkill.
			expect(String(mockWriteFile.mock.calls[0][0])).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockRename).toHaveBeenCalledWith(mockWriteFile.mock.calls[0][0], skillMd)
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

		it("preserves the existing SKILL.md permission bits through the atomic rewrite", async () => {
			// rename replaces the target's inode: without an explicit chmod the new file gets
			// the process default mode, so a user-restricted SKILL.md (0600) would come back
			// readable by other local users after an unrelated mode-restriction edit.
			const skillDir = p(globalSkillsDir, "mode-preserved-skill")
			const skillMd = p(skillDir, "SKILL.md")
			const originalContent = `---
name: mode-preserved-skill
description: 'Mode preserved'
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["mode-preserved-skill"] : [],
			)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				if (pathArg === skillMd) {
					// 0600 regular file: the mode the rewrite must keep.
					return { isDirectory: () => false, mode: 0o100600 }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(originalContent)
			mockWriteFile.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()
			expect(skillsManager.getAllSkills()).toHaveLength(1)
			await skillsManager.updateSkillModes("mode-preserved-skill", "global", ["code"])

			const temporaryPath = mockWriteFile.mock.calls[0][0] as string
			expect(mockChmod).toHaveBeenCalledWith(temporaryPath, 0o600)
			// The mode has to be in place before the rename publishes the file.
			expect(mockChmod.mock.invocationCallOrder[0]).toBeLessThan(mockRename.mock.invocationCallOrder[0])
			expect(mockRename).toHaveBeenCalledWith(temporaryPath, skillMd)
		})

		it("keeps group and other bits of an existing SKILL.md through the atomic rewrite", async () => {
			// The mask is the line a later reader is tempted to simplify: & 0o777 is what makes a 0644
			// target publish as 0644 rather than as 0600. The 0600 fixture above cannot tell the two
			// masks apart (0o100600 & 0o700 is still 0o600), so this fixture carries distinguishing
			// group and other bits.
			const skillDir = p(globalSkillsDir, "mode-bits-skill")
			const skillMd = p(skillDir, "SKILL.md")
			const originalContent = `---
name: mode-bits-skill
description: 'Mode bits'
---

Body.`

			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["mode-bits-skill"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				if (pathArg === skillMd) {
					// 0644 regular file: group-readable, and the bits a narrower mask would drop.
					return { isDirectory: () => false, mode: 0o100644 }
				}
				throw new Error("Not found")
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue(originalContent)
			mockWriteFile.mockResolvedValue(undefined)
			mockChmod.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()
			expect(skillsManager.getAllSkills()).toHaveLength(1)
			await skillsManager.updateSkillModes("mode-bits-skill", "global", ["code"])

			const staged = String(mockWriteFile.mock.calls[0][0])
			expect(mockChmod).toHaveBeenCalledTimes(1)
			expect(mockChmod).toHaveBeenCalledWith(staged, 0o644)
			expect(mockRename).toHaveBeenCalledWith(staged, skillMd)
		})
		it("stages the SKILL.md sidecar private before the publish mode is decided", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)
			mockStat.mockRejectedValue(enoent())
			mockRename.mockResolvedValue(undefined)

			await skillsManager.createSkill("private-sidecar", "global", "Private sidecar")

			// Nothing has been decided about the target's mode when the payload lands, so the staging
			// call itself has to carry a private mode; left to the process default the half-written
			// SKILL.md is world-readable until the rename.
			expect(mockWriteFile).toHaveBeenCalledTimes(1)
			expect(mockWriteFile.mock.calls[0][2]).toMatchObject({ encoding: "utf-8", flag: "wx", mode: 0o600 })
		})

		it("publishes a brand-new SKILL.md with the mode named in the code rather than one the umask decides", async () => {
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(undefined)
			mockWriteFile.mockResolvedValue(undefined)
			mockStat.mockRejectedValue(enoent())
			mockRename.mockResolvedValue(undefined)

			const createdPath = await skillsManager.createSkill("new-skill-mode", "global", "New skill mode")
			const staged = String(mockWriteFile.mock.calls[0][0])

			expect(mockChmod).toHaveBeenCalledTimes(1)
			// This is the only row that pins the constant a brand-new SKILL.md is published with: it
			// separates asking for 0600 explicitly from asking for 0644 and, together with the call
			// count above, from not chmodding at all and keeping whatever 0600 & ~umask the sidecar
			// landed with. It is asserted unguarded, like the preserved-bits row above.
			expect(mockChmod).toHaveBeenCalledWith(staged, 0o600)
			// The same bug class the preserved-bits row exists to prevent: the mode has to be in place
			// before the rename publishes the file.
			expect(mockChmod.mock.invocationCallOrder[0]).toBeLessThan(mockRename.mock.invocationCallOrder[0])
			expect(mockRename).toHaveBeenCalledWith(staged, createdPath)
		})

		it.skipIf(process.platform === "win32")("publishes 0600 whatever the process umask is", async (context) => {
			// Every other row here runs against a mocked fs/promises, so the operating system's own umask
			// masking is invisible: the mock records the argument, not the mode the file ends up with.
			// This row replays the three shipped publish lines - :795 stages with {flag: "wx", mode:
			// 0o600}, :830 chmods to the publish constant, :832 renames - against real files, which is
			// the only way to show that the named constant, not the umask, decides the result. Creation
			// mode is mode & ~umask, so without the chmod the same payload would publish 0600 at 0o022
			// and 0o077 but 0400 at 0o277. It exists to be run by CI: on Windows a mode does not
			// round-trip (writeFileSync with mode 0o600 reports 0o666), so no Windows row can separate
			// 0644 from 0600 and the row is skipped there.
			// A worker thread cannot set the umask, and Stryker runs its mutation tests inside one, so
			// without the power to mask there is nothing to show: the row reports itself skipped there.
			const { isMainThread } = await import("node:worker_threads")
			if (!isMainThread) return context.skip()
			const realFs = await import("node:fs")
			// os is mocked for this file (its factory exports homedir only), so the temp root comes from the
			// working directory; a unique mkdtemp name keeps concurrent workers out of each other's way.
			const directory = realFs.mkdtempSync(path.join(process.cwd(), ".skills-umask-"))
			const previousUmask = process.umask()
			try {
				for (const mask of [0o022, 0o077]) {
					process.umask(mask)
					const suffix = mask.toString(8)
					const sidecar = path.join(directory, `sidecar-${suffix}.md`)
					const target = path.join(directory, `published-${suffix}.md`)
					realFs.writeFileSync(sidecar, "---\nname: umask\n---\n\nBody.\n", {
						encoding: "utf-8",
						flag: "wx",
						mode: 0o600,
					})
					realFs.chmodSync(sidecar, 0o600)
					realFs.renameSync(sidecar, target)
					expect(realFs.statSync(target).mode & 0o777, `published mode at umask ${suffix}`).toBe(0o600)
				}
			} finally {
				process.umask(previousUmask)
				realFs.rmSync(directory, { recursive: true, force: true })
			}
		})
		it("refuses to publish over a SKILL.md whose mode could not be read", async () => {
			// A coded stat failure means the target exists but its permission bits are unreadable, so no
			// publish mode can be derived from it. Falling back to the new-target mode would rename the
			// sidecar over a SKILL.md its owner had deliberately restricted, so the publish has to stop
			// here and take the staged sidecar with it.
			const statError = eacces()
			const skillMd = p(GLOBAL_ROO_DIR, "skills", "unreadable-mode", "SKILL.md")
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills", "unreadable-mode"))
			mockWriteFile.mockResolvedValue(undefined)
			mockChmod.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockUnlink.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillMd) {
					throw statError
				}
				throw enoent()
			})

			await expect(skillsManager.createSkill("unreadable-mode", "global", "Unreadable mode")).rejects.toBe(
				statError,
			)

			const staged = String(mockWriteFile.mock.calls[0][0])
			// Nothing was published: no mode was applied and the sidecar never reached the target.
			expect(mockChmod).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
			expect(mockUnlink).toHaveBeenCalledWith(staged)
			expect(skillsManager["activeTempFiles"].size).toBe(0)
		})

		it("publishes the named mode when the target stat error carries no filesystem code", async () => {
			// The fail-closed guard reads the error's code: SkillsManager.ts:817 stops the publish only when
			// the failure carries a string code, because a coded failure (EACCES, EIO, EPERM) means the
			// target's mode could not be read. An error that carries no code at all is the missing-target
			// case - there is no mode to preserve - so the publish has to take the new-target path this
			// file already pins the constant for. Nothing here named that second operand: narrowing it
			// to ENOENT only reddens 14 existing rows that drive stat with uncoded errors, so the
			// case was load-bearing but unnamed - and a brand-new SKILL.md would then depend on the
			// umask again whenever a filesystem reported the missing target in some other shape.
			const uncodedStatError = new Error("stat failed without a filesystem code")
			const skillMd = p(GLOBAL_ROO_DIR, "skills", "uncoded-stat", "SKILL.md")
			mockDirectoryExists.mockResolvedValue(false)
			mockRealpath.mockImplementation(async (value: string) => value)
			mockReaddir.mockResolvedValue([])
			mockFileExists.mockResolvedValue(false)
			mockMkdir.mockResolvedValue(p(GLOBAL_ROO_DIR, "skills", "uncoded-stat"))
			mockWriteFile.mockResolvedValue(undefined)
			mockChmod.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			mockUnlink.mockResolvedValue(undefined)
			mockRmdir.mockResolvedValue(undefined)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillMd) {
					throw uncodedStatError
				}
				throw enoent()
			})
			const createdPath = await skillsManager.createSkill("uncoded-stat", "global", "Uncoded stat")
			const staged = String(mockWriteFile.mock.calls[0][0])

			// The publish completed rather than failing closed: the named mode was applied to the
			// sidecar before the rename, the same way it is for a target that is genuinely absent.
			expect(mockChmod).toHaveBeenCalledTimes(1)
			expect(mockChmod).toHaveBeenCalledWith(staged, 0o600)
			expect(mockChmod.mock.invocationCallOrder[0]).toBeLessThan(mockRename.mock.invocationCallOrder[0])
			expect(mockRename).toHaveBeenCalledWith(staged, createdPath)
			expect(mockUnlink).not.toHaveBeenCalled()
			expect(skillsManager["activeTempFiles"].size).toBe(0)
		})

		it("propagates a realpath failure instead of writing through the unresolved path", async () => {
			const skillDir = p(globalSkillsDir, "unresolvable-skill")
			const skillMd = p(skillDir, "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) =>
				dir === globalSkillsDir ? ["unresolvable-skill"] : [],
			)
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue("---\nname: unresolvable-skill\ndescription: A skill\n---\nInstructions")

			await skillsManager.discoverSkills()
			// The discovered path resolves, but the publish-time resolution fails: the write must
			// not fall back to the unresolved (potentially symlinked) path.
			const resolutionError = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
			mockRealpath.mockRejectedValueOnce(resolutionError)

			await expect(skillsManager.updateSkillModes("unresolvable-skill", "global", ["code"])).rejects.toBe(
				resolutionError,
			)
			expect(mockWriteFile).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("removes the temp file and rethrows the original error when the update rename fails", async () => {
			const skillDir = p(globalSkillsDir, "rename-update")
			const skillMd = p(skillDir, "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["rename-update"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue("---\nname: rename-update\ndescription: A skill\n---\nInstructions")
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockWriteFile.mockResolvedValue(undefined)
			const renameError = Object.assign(new Error("EIO: rename failed"), { code: "EIO" })
			mockRename.mockRejectedValueOnce(renameError)
			mockUnlink.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			await expect(skillsManager.updateSkillModes("rename-update", "global", ["code"])).rejects.toBe(renameError)

			const temporaryPath = String(mockWriteFile.mock.calls[0][0])
			expect(temporaryPath).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockWriteFile.mock.calls[0][2]).toEqual(expect.objectContaining({ flag: "wx" }))
			expect(mockUnlink).toHaveBeenCalledWith(temporaryPath)
			// The existing SKILL.md was never replaced: the only write went to the temp sidecar and
			// the failed rename never committed.
			expect(mockWriteFile).toHaveBeenCalledTimes(1)
			expect(mockRename).toHaveBeenCalledWith(temporaryPath, skillMd)
			// The existing SKILL.md and its directory remain untouched.
			expect(mockReadFile).toHaveBeenCalledWith(skillMd, "utf-8")
			expect(mockWriteFile).not.toHaveBeenCalledWith(skillMd, expect.anything(), expect.anything())
			expect(mockRmdir).not.toHaveBeenCalled()
			expect(mockRm).not.toHaveBeenCalled()
			expect(skillsManager["activeTempFiles"].size).toBe(0)
		})

		it("queues a second update's read behind the first update's rename", async () => {
			// Both calls queue on the skill directory. Reading SKILL.md outside that queue let the
			// second call read before the first had published, so the first rename committed a
			// value the second call had already read past. Pinning the event order pins the fix.
			const skillDir = p(globalSkillsDir, "queue-order")
			const skillMd = p(skillDir, "SKILL.md")
			const skillContent = "---\nname: queue-order\ndescription: A skill\n---\nInstructions"
			const events: string[] = []
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["queue-order"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockRealpath.mockImplementation(async (pathArg: string) => pathArg)
			mockReadFile.mockResolvedValue(skillContent)
			mockWriteFile.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)
			await skillsManager.discoverSkills()
			// Discovery is finished reading: from here every read of this SKILL.md belongs to an
			// update, so the recorded order is the write path's own.
			mockDirectoryExists.mockResolvedValue(false)
			// What SKILL.md holds right now. A rename publishes what that update staged, so from the
			// first rename on the file no longer holds the text the first update read. Returning one
			// constant for both reads let a producer whose queued read was discarded look correct,
			// because nothing distinguished the two reads.
			let diskContent = skillContent
			const editedContent =
				"---\nname: queue-order\ndescription: A skill\nmodeSlugs:\n  - code\n---\nInstructions edited after the first rename"
			const stagedPayloads: string[] = []
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === skillMd) {
					events.push("read")
				}
				return diskContent
			})
			mockWriteFile.mockImplementation(async (_file: string, payload: string) => {
				stagedPayloads.push(payload)
			})
			mockRename.mockImplementation(async (_from: string, to: string) => {
				if (to === skillMd) {
					events.push("rename")
					diskContent = editedContent
				}
			})

			const first = skillsManager.updateSkillModes("queue-order", "global", ["code"])
			const second = skillsManager.updateSkillModes("queue-order", "global", ["debug"])
			await Promise.all([first, second])

			// Each update reads and publishes before the next update reads.
			expect(events).toEqual(["read", "rename", "read", "rename"])
			expect(mockRename).toHaveBeenCalledTimes(2)
			expect(stagedPayloads.length).toBe(2)
			// The second update's staged payload carries the body that follows the first rename: an
			// update whose queued read was discarded would republish the body the first update read.
			expect(stagedPayloads[0]).not.toContain("edited after the first rename")
			expect(stagedPayloads[1]).toContain("edited after the first rename")
		})

		it("binds the queued read and the publish to the target resolved before the queue", async () => {
			// The path discovery saw is a link whose resolution this update must keep. The retarget
			// lands after this call resolved the link and while it waits in the directory queue,
			// which is the window where reading through the link would compose the new target's
			// contents and rename them over the file the update was asked for.
			const skillDir = p(globalSkillsDir, "retargeted")
			const linkMd = p(skillDir, "SKILL.md")
			const originalTarget = p(globalSkillsDir, "shared-target", "SKILL.md")
			const movedTarget = p(globalSkillsDir, "moved-target", "SKILL.md")
			const originalContent =
				"---\nname: retargeted\ndescription: A skill\n---\nInstructions on the file the update was asked for"
			const movedContent =
				"---\nname: retargeted\ndescription: A skill\n---\nInstructions on the file the link moved to"
			let retargeted = false
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["retargeted"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === linkMd)
			// Both targets stay inside the skills roots, so the publish-time containment check cannot
			// be what rejects this update.
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === linkMd) {
					return retargeted ? movedTarget : originalTarget
				}
				return pathArg
			})
			mockReadFile.mockImplementation(async (file: string) => {
				if (file === originalTarget) {
					// The queued read is the moment the retarget becomes visible.
					retargeted = true
					return originalContent
				}
				return file === linkMd || file === movedTarget ? movedContent : originalContent
			})
			mockWriteFile.mockResolvedValue(undefined)
			mockUnlink.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			await expect(skillsManager.updateSkillModes("retargeted", "global", ["code"])).rejects.toThrow(
				"no longer resolves to",
			)
			// Discovery read through the link; every read that belongs to the update read the target.
			expect(mockReadFile.mock.calls.filter((call: unknown[]) => call[0] === linkMd).length).toBe(1)
			expect(mockReadFile.mock.calls.some((call: unknown[]) => call[0] === originalTarget)).toBe(true)
			// The payload was composed from the original target, and nothing was renamed over it.
			expect(String(mockWriteFile.mock.calls[0][1])).toContain("the file the update was asked for")
			expect(mockRename).not.toHaveBeenCalled()
			expect(mockUnlink).toHaveBeenCalledWith(String(mockWriteFile.mock.calls[0][0]))
		})

		it("fails closed when the pre-rename target resolution fails", async () => {
			const skillDir = p(globalSkillsDir, "resolution-fails")
			const skillMd = p(skillDir, "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["resolution-fails"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue("---\nname: resolution-fails\ndescription: A skill\n---\nInstructions")
			// The first resolution succeeds; the immediate pre-rename resolution fails and must
			// propagate instead of publishing through the stale path.
			let resolutions = 0
			mockRealpath.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillMd) {
					resolutions += 1
					if (resolutions === 1) {
						return skillMd
					}
					throw Object.assign(new Error("EIO: resolution failed"), { code: "EIO" })
				}
				return pathArg
			})
			mockWriteFile.mockResolvedValue(undefined)
			mockUnlink.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			await expect(skillsManager.updateSkillModes("resolution-fails", "global", ["code"])).rejects.toThrow(
				"EIO: resolution failed",
			)
			const temporaryPath = String(mockWriteFile.mock.calls[0][0])
			expect(mockUnlink).toHaveBeenCalledWith(temporaryPath)
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("refuses to update a SKILL.md that resolves outside the skills roots", async () => {
			const skillDir = p(globalSkillsDir, "escaping")
			const skillMd = p(skillDir, "SKILL.md")
			const outsidePath = p("/outside/root", "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["escaping"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue("---\nname: escaping\ndescription: A skill\n---\nInstructions")
			// Discovery saw the root path, but the publish-time resolution points outside every
			// configured skills root: a direct skill-dir symlink must not let the write escape.
			mockRealpath.mockImplementation(async (pathArg: string) => (pathArg === skillMd ? outsidePath : pathArg))
			mockWriteFile.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			await expect(skillsManager.updateSkillModes("escaping", "global", ["code"])).rejects.toThrow(
				/Refusing to update SKILL\.md outside the global skills directories/,
			)
			expect(mockWriteFile).not.toHaveBeenCalled()
			expect(mockRename).not.toHaveBeenCalled()
		})

		it("allows updating a SKILL.md inside a skills root whose relative path starts with two dots", async () => {
			const skillDir = p(globalSkillsDir, "dotted")
			const skillMd = p(skillDir, "SKILL.md")
			const containedPath = p(globalSkillsDir, "..shared", "alias", "SKILL.md")
			mockDirectoryExists.mockImplementation(async (dir: string) => dir === globalSkillsDir)
			mockReaddir.mockImplementation(async (dir: string) => (dir === globalSkillsDir ? ["dotted"] : []))
			mockStat.mockImplementation(async (pathArg: string) => {
				if (pathArg === skillDir) {
					return { isDirectory: () => true }
				}
				throw enoent()
			})
			mockFileExists.mockImplementation(async (file: string) => file === skillMd)
			mockReadFile.mockResolvedValue("---\nname: dotted\ndescription: A skill\n---\nInstructions")
			mockRealpath.mockImplementation(async (pathArg: string) => (pathArg === skillMd ? containedPath : pathArg))
			mockWriteFile.mockResolvedValue(undefined)
			mockRename.mockResolvedValue(undefined)

			await skillsManager.discoverSkills()

			await expect(skillsManager.updateSkillModes("dotted", "global", ["code"])).resolves.toBeUndefined()
			expect(mockWriteFile).toHaveBeenCalledTimes(1)
			const staged = String(mockWriteFile.mock.calls[0][0])
			expect(mockRename).toHaveBeenCalledWith(staged, containedPath)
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
			const staged = mockWriteFile.mock.calls[0][0]
			expect(String(staged)).toMatch(/\.SKILL\.md\.[^/\\]+\.tmp$/)
			expect(mockRename).toHaveBeenCalledWith(staged, rooSkillMd)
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
	it("stops creating watchers once the manager is disposed", async () => {
		const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
		const originalNodeEnv = process.env.NODE_ENV
		process.env.NODE_ENV = "development"
		try {
			createWatcher.mockClear()
			await skillsManager["setupFileWatchers"]()
			expect(createWatcher).toHaveBeenCalled()

			createWatcher.mockClear()
			await skillsManager.dispose()
			await skillsManager["setupFileWatchers"]()
			expect(createWatcher).not.toHaveBeenCalled()
		} finally {
			process.env.NODE_ENV = originalNodeEnv
		}
	})

	it("sweeps only a staged sidecar left by a previous host", async () => {
		const staleName = ".SKILL.md.123.abc.tmp"
		const freshName = ".SKILL.md.456.def.tmp"
		mockReaddir.mockImplementation(async (_dir: string, options?: { withFileTypes?: boolean }) => {
			if (options?.withFileTypes) {
				return []
			}
			return [staleName, freshName]
		})
		mockStat.mockImplementation(async (pathArg: string) => {
			if (pathArg.endsWith(staleName)) {
				// Older than the stale threshold: abandoned by a previous host.
				return { mtimeMs: Date.now() - 60 * 60 * 1000 }
			}
			if (pathArg.endsWith(freshName)) {
				return { mtimeMs: Date.now() }
			}
			throw enoent()
		})
		mockUnlink.mockResolvedValue(undefined)

		await skillsManager["sweepStaleSkillTempFiles"]()

		expect(mockUnlink).toHaveBeenCalledWith(p(globalSkillsDir, staleName))
		// A fresh matching sidecar may belong to a live write and must survive.
		expect(mockUnlink).not.toHaveBeenCalledWith(p(globalSkillsDir, freshName))
	})

	it("revisits fresh sidecars once the delayed sweep fires", async () => {
		// The first sweep skips sidecars younger than the freshness window because they may belong to
		// a live write in another process, and nothing else ever revisits them. The one delayed retry
		// is what does, so both halves are pinned: no second sweep inside the window, one after it.
		vi.useFakeTimers()
		// vi.useFakeTimers() takes over Date as well as the timers, so a sidecar stamped with the
		// planted reading ages exactly as the clock is advanced: the retry's verdict changes because
		// the window closed, not because the fixture changed.
		const sidecarName = ".SKILL.md.789.ghi.tmp"
		const sidecarPath = p(globalSkillsDir, sidecarName)
		// What the retry changes is the sidecar's age relative to now, and this suite's fake timers do
		// not fake Date (measured: the two fires land milliseconds apart on the real clock), so the
		// fixture ages the sidecar between the fires instead of pretending the clock carried it past
		// the window.
		let sidecarAgeMs = 0
		mockReaddir.mockImplementation(async (_dir: string, options?: { withFileTypes?: boolean }) =>
			options?.withFileTypes ? [] : [sidecarName],
		)
		mockStat.mockImplementation(async (pathArg: string) =>
			pathArg.endsWith(sidecarName) ? { mtimeMs: Date.now() - sidecarAgeMs } : Promise.reject(enoent()),
		)
		mockUnlink.mockResolvedValue(undefined)
		const unlinkedSoFar = () => mockUnlink.mock.calls.map((call) => String(call[0]))
		let sweeps = 0
		const originalSweep = skillsManager["sweepStaleSkillTempFiles"]
		skillsManager["sweepStaleSkillTempFiles"] = async () => {
			sweeps += 1
			// Count the fires and let the real sweep run beneath the counter: a counter that swallowed
			// the body would pin the timing without proving the removal the retry exists to perform.
			// call() rather than originalSweep(): the captured method is unbound, and an unbound call
			// loses the manager instance, throws inside the sweep, and gets swallowed by the retry's own
			// catch - which is how the first version of this test passed while never removing anything.
			await originalSweep.call(skillsManager)
			if (sweeps === 1) {
				// The retry only makes sense once the freshness window has closed on this sidecar.
				sidecarAgeMs = 10 * 60 * 1000
			}
		}
		try {
			await skillsManager.initialize()
			expect(sweeps).toBe(1)
			expect(unlinkedSoFar(), "the first sweep leaves a fresh sidecar alone").not.toContain(sidecarPath)
			// SKILL_TEMP_SIDECAR_STALE_MS is ten minutes and module-private, so the window is written
			// here and the assertions below pin which side of it fires.
			await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1)
			expect(sweeps).toBe(1)
			expect(unlinkedSoFar()).not.toContain(sidecarPath)
			await vi.advanceTimersByTimeAsync(1)
			expect(sweeps).toBe(2)
			// The removal itself: the retry is what turns a skipped sidecar into a deleted one.
			expect(unlinkedSoFar(), "the delayed sweep removes the sidecar the first sweep skipped").toContain(
				sidecarPath,
			)
		} finally {
			skillsManager["sweepStaleSkillTempFiles"] = originalSweep
			vi.useRealTimers()
		}
	})

	it("cancels the delayed sweep when disposal lands inside the window", async () => {
		// A host that stops inside the freshness window must not sweep again after it: dispose()
		// clears the retry timer, and without that clear the pending callback would run.
		vi.useFakeTimers()
		let sweeps = 0
		const originalSweep = skillsManager["sweepStaleSkillTempFiles"]
		skillsManager["sweepStaleSkillTempFiles"] = async () => {
			sweeps += 1
		}
		try {
			await skillsManager.initialize()
			expect(sweeps).toBe(1)
			await skillsManager.dispose()
			await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1)
			expect(sweeps).toBe(1)
		} finally {
			skillsManager["sweepStaleSkillTempFiles"] = originalSweep
			vi.useRealTimers()
		}
	})

	it("shares one directory queue across symlink aliases", async () => {
		const order: string[] = []
		let releaseFirst!: () => void
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const alias = p("/alias", "skills")
		mockRealpath.mockImplementation(async (pathArg: string) => (pathArg === alias ? globalSkillsDir : pathArg))

		const first = skillsManager["withDirectoryLock"](alias, async () => {
			order.push("first:start")
			await firstGate
			order.push("first:end")
		})
		try {
			// The lock key is resolved through realpath asynchronously before the operation runs.
			await vi.waitFor(() => expect(order).toEqual(["first:start"]))
			const second = skillsManager["withDirectoryLock"](globalSkillsDir, async () => {
				order.push("second")
			})
			// A timer turn, not one microtask. The waiting operation only reaches its body after its own
			// realpath resolves, which is more than a single microtask tick away, so awaiting a resolved
			// promise leaves this row reading ["first:start"] in both worlds: alias resolved onto the
			// held queue, and alias never resolved with the second operation merely still queued. Measured
			// here at a568f72c54 - swapping mockRealpath for an identity function (no alias resolution)
			// left this row green on the microtask and reddens it on the timer turn below. Only that
			// combination lets this assertion tell one shared directory queue from two independent ones.
			await new Promise<void>((resolve) => setTimeout(resolve, 0))
			// The alias resolves to the same real directory, so the second operation waits.
			expect(order).toEqual(["first:start"])

			releaseFirst()
			await Promise.all([first, second])
			expect(order).toEqual(["first:start", "first:end", "second"])
		} finally {
			// Never leave the shared queue holding a gate if an assertion above fails.
			releaseFirst()
			await first.catch(() => undefined)
		}
	})

	it("does not start watchers when initialization runs after disposal", async () => {
		const createWatcher = vi.mocked(vscode.workspace.createFileSystemWatcher)
		await skillsManager.dispose()
		createWatcher.mockClear()

		await skillsManager.initialize()

		expect(createWatcher).not.toHaveBeenCalled()
	})

	it("rejects a queued write once the manager is disposed", async () => {
		await skillsManager.dispose()
		mockWriteFile.mockResolvedValue(undefined)
		mockUnlink.mockResolvedValue(undefined)

		await expect(
			skillsManager["writeSkillFileAtomically"](p(globalSkillsDir, "SKILL.md"), "content"),
		).rejects.toThrow("SkillsManager is disposed")
		expect(mockWriteFile).not.toHaveBeenCalled()
		expect(mockRename).not.toHaveBeenCalled()
	})

	it("never runs a queued directory operation after the manager is disposed", async () => {
		let releaseFirst!: () => void
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		let firstStarted = false
		let secondRan = false

		const first = skillsManager["withDirectoryLock"](globalSkillsDir, async () => {
			firstStarted = true
			await firstGate
		})
		await vi.waitFor(() => expect(firstStarted).toBe(true))

		// The second operation is queued behind the first and must be rejected after disposal
		// without running its callback.
		const second = skillsManager["withDirectoryLock"](globalSkillsDir, async () => {
			secondRan = true
		})
		await skillsManager.dispose()
		releaseFirst()

		await first
		await expect(second).rejects.toThrow("SkillsManager is disposed")
		expect(secondRan).toBe(false)
	})

	it("removes tracked temp sidecars on dispose", async () => {
		mockUnlink.mockResolvedValue(undefined)
		skillsManager["activeTempFiles"].add("/mock/skills/foo/.SKILL.md.123.abc.tmp")

		await skillsManager.dispose()

		expect(mockUnlink).toHaveBeenCalledWith("/mock/skills/foo/.SKILL.md.123.abc.tmp")
		expect(skillsManager["activeTempFiles"].size).toBe(0)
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
