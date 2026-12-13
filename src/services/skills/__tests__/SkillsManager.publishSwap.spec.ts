// Real-filesystem race tests for SKILL.md publication (#2203).
// The mocked SkillsManager.spec.ts cannot swap a directory mid-publish.
// This file uses real temporary directories and real symlinks.
//
// Invariant: a publication lands only inside the pinned skills root.
// A refusal leaves no staged sidecar file behind.
//
// On directory-handle platforms (Linux), the fixed code publishes through
// /proc/self/fd/<dirfd> relative to the pinned parent. A path swap after
// pinning cannot redirect the write: publication is refused, or it lands
// in the pinned directory only. The outside file never changes.
// On other platforms, the fixed code pins (dev, ino) and re-checks before
// rename. A late swap refuses publication and removes the staged file.
//
// RED proof: run this file against the pre-fix SkillsManager. The path
// write follows the swapped symlink and overwrites the outside file.

import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"

// Mock vscode before importing SkillsManager (same pattern as SkillsManager.spec.ts).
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

// The global roo directory points at a per-test temp root. Mock roo-config
// so getGlobalRooDirectory returns that root. The variable is read lazily.
// SkillsManager imports "../roo-config" from services/skills/, which is
// services/roo-config (index). The mock path is relative to this file.
const { state } = vi.hoisted(() => ({ state: { globalDir: "" } }))

vi.mock("../../roo-config", () => ({
	getGlobalRooDirectory: () => state.globalDir,
	getGlobalAgentsDirectory: () => path.join(state.globalDir, ".agents-empty"),
	getProjectAgentsDirectoryForCwd: (cwd: string) => path.join(cwd, ".agents"),
	directoryExists: async (dir: string) => {
		try {
			return (await fs.stat(dir)).isDirectory()
		} catch {
			return false
		}
	},
	fileExists: async (file: string) => {
		try {
			return (await fs.stat(file)).isFile()
		} catch {
			return false
		}
	},
}))

vi.mock("../../../i18n", () => ({
	t: (key: string, params?: Record<string, unknown>) => {
		const text: Record<string, string> = {
			"skills:errors.already_exists": `Skill "${params?.name}" already exists at ${params?.path}`,
			"skills:errors.not_found": `Skill "${params?.name}" not found`,
		}
		return text[key] ?? key
	},
}))

import { SkillsManager } from "../SkillsManager"

const SKILL_CONTENT = `---
name: swap-skill
description: A skill for swap tests
---
Original instructions`

async function makeLayout() {
	const base = await fs.mkdtemp(path.join(os.tmpdir(), "skillswap-"))
	const globalDir = path.join(base, "roo")
	const skillsRoot = path.join(globalDir, "skills")
	const skillDir = path.join(skillsRoot, "swap-skill")
	const outside = path.join(base, "outside")
	await fs.mkdir(skillDir, { recursive: true })
	await fs.mkdir(outside)
	await fs.writeFile(path.join(skillDir, "SKILL.md"), SKILL_CONTENT)
	await fs.writeFile(path.join(outside, "SKILL.md"), "OUTSIDE-ORIGINAL")
	state.globalDir = globalDir
	const provider = {
		cwd: base,
		customModesManager: { getCustomModes: vi.fn().mockResolvedValue([]) },
	}
	const manager = new SkillsManager(provider as never)
	await manager.discoverSkills()
	return { base, skillsRoot, skillDir, outside, manager }
}

async function assertNoStagedLeftovers(dir: string) {
	for (const entry of await fs.readdir(dir)) {
		expect(entry.startsWith(".SKILL.md.tmp-")).toBe(false)
	}
}

describe("SKILL.md publication race (#2203)", () => {
	it.skipIf(process.platform === "win32")(
		"updateSkillModes never writes outside the root after a parent swap",
		async () => {
			const { skillDir, outside, manager } = await makeLayout()
			try {
				// Swap the skill directory for a symlink to the outside dir
				// after discovery has recorded the skill path.
				await fs.rm(skillDir, { recursive: true })
				await fs.symlink(outside, skillDir, "dir")

				let refused = false
				try {
					await manager.updateSkillModes("swap-skill", "global", ["code"])
				} catch {
					refused = true
				}

				// The outside file must never receive the update.
				expect(await fs.readFile(path.join(outside, "SKILL.md"), "utf8")).toBe("OUTSIDE-ORIGINAL")
				if (refused) {
					// A refusal cleans the staged sidecar. Search again.
					await assertNoStagedLeftovers(skillDir)
				}
			} finally {
				await manager.dispose()
			}
		},
	)

	// Pending-swap test (PR #2955 round 1): the swap lands while the
	// update call is pending, after pinning. The pinned handle decides.
	it.skipIf(process.platform === "win32")(
		"updateSkillModes never writes outside after a swap while pending",
		async () => {
			const { skillDir, outside, manager } = await makeLayout()
			let pinnedDir = ""
			try {
				// Deterministic barrier (PR #2955 round 2). The hook runs
				// after pinning, before staging. The swap lands while the
				// call is pending. Errors propagate; nothing is swallowed.
				const barrier = async () => {
					pinnedDir = skillDir
					await fs.rm(skillDir, { recursive: true })
					await fs.symlink(outside, skillDir, "dir")
				}
				// Bracket access for the private test hook (typed-test rule).
				;(manager as unknown as { testPublishBarrier?: () => Promise<void> }).testPublishBarrier = barrier
				let refused = false
				try {
					await manager.updateSkillModes("swap-skill", "global", ["code"])
				} catch {
					refused = true
				}
				expect(pinnedDir).toBe(skillDir)
				expect(await fs.readFile(path.join(outside, "SKILL.md"), "utf8")).toBe("OUTSIDE-ORIGINAL")
				if (refused) {
					// Check the pinned directory retained by the barrier.
					const pinnedEntries = await fs.readdir(pinnedDir).catch(() => [] as string[])
					for (const entry of pinnedEntries) {
						expect(entry.startsWith(".SKILL.md.tmp-")).toBe(false)
					}
				}
			} finally {
				await manager.dispose()
			}
		},
	)

	it.skipIf(process.platform === "win32")(
		"updateSkillModes publishes inside the root when no swap occurs",
		async () => {
			const { skillDir, manager } = await makeLayout()
			try {
				await manager.updateSkillModes("swap-skill", "global", ["code"])
				const content = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8")
				expect(content).toContain("modeSlugs:")
				expect(content).toContain("- code")
				await assertNoStagedLeftovers(skillDir)
			} finally {
				await manager.dispose()
			}
		},
	)

	it.skipIf(process.platform === "win32")(
		"createSkill never writes outside the root after a parent swap",
		async () => {
			const { base, skillsRoot, outside, manager } = await makeLayout()
			try {
				// Point the skills root entry at the outside dir before create.
				// Discovery already ran, so only the publish step can follow it.
				await fs.rm(skillsRoot, { recursive: true })
				await fs.symlink(outside, skillsRoot, "dir")
				const newSkillDir = path.join(skillsRoot, "new-skill")

				let refused = false
				try {
					const created = await manager.createSkill("new-skill", "global", "A new skill")
					// If creation succeeded, the file must live under the real root,
					// not under the outside target. A realpath check decides.
					const realCreated = await fs.realpath(created)
					expect(realCreated.startsWith(base)).toBe(true)
					expect(realCreated).not.toContain(path.join(base, "outside"))
				} catch {
					refused = true
				}

				expect(await fs.readFile(path.join(outside, "SKILL.md"), "utf8")).toBe("OUTSIDE-ORIGINAL")
				// No escaped skill directory in the outside root.
				const outsideEntries = await fs.readdir(outside)
				expect(outsideEntries).not.toContain("new-skill")
				if (refused) {
					await assertNoStagedLeftovers(outside)
				}
				void newSkillDir
			} finally {
				await manager.dispose()
			}
		},
	)
})
