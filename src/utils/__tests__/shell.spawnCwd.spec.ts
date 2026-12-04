// npx vitest run utils/__tests__/shell.spawnCwd.spec.ts
//
// Pins the pure spawn-cwd helpers behind the issue #2811 guard:
// a UNC workspace cwd under cmd.exe on Windows must spawn in a safe
// directory, and the caller must receive a notice naming it.

import { tmpdir } from "os"

import { isCmdExeShellPath, isUncPath, resolveExecaSpawnCwd } from "../shell"

const CMD_SHELL = "C:\\Windows\\System32\\cmd.exe"
const PWSH_SHELL = "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
const UNC_CWD = "\\\\wsl.localhost\\Ubuntu\\home\\user\\proj"
const DRIVE_CWD = "C:\\Users\\u\\proj"
const FALLBACK = "C:\\safe-fallback"

describe("isUncPath", () => {
	it.each([
		["\\\\wsl.localhost\\Ubuntu\\home\\user", true],
		["\\\\server\\share", true],
		["C:\\Users\\u", false],
		["\\\\?\\C:\\very\\long\\path", false],
		["\\\\.\\pipe\\name", false],
		["\\Users\\u", false],
		["relative\\path", false],
		["", false],
	])("%s → %s", (input, expected) => {
		expect(isUncPath(input)).toBe(expected)
	})
})

describe("isCmdExeShellPath", () => {
	it.each([
		["C:\\Windows\\System32\\cmd.exe", true],
		["C:\\Windows\\System32\\CMD.EXE", true],
		["D:/tools/cmd.exe", true],
		["cmd.exe", true],
		["CMD.EXE", true],
		[PWSH_SHELL, false],
		["cmd", false],
		["C:\\Windows\\System32\\cmdhost.exe", false],
	])("%s → %s", (input, expected) => {
		expect(isCmdExeShellPath(input)).toBe(expected)
	})
})

describe("resolveExecaSpawnCwd", () => {
	it.each([
		["win32", CMD_SHELL, UNC_CWD, FALLBACK, true],
		["win32", "cmd.exe", UNC_CWD, FALLBACK, true],
		["win32", CMD_SHELL, DRIVE_CWD, FALLBACK, false],
		["win32", PWSH_SHELL, UNC_CWD, FALLBACK, false],
		["darwin", CMD_SHELL, UNC_CWD, FALLBACK, false],
		["linux", CMD_SHELL, UNC_CWD, FALLBACK, false],
	])("platform %s, shell %s, cwd %s → guarded: %s", (platform, shellPath, cwd, fallback, guarded) => {
		const plan = resolveExecaSpawnCwd(shellPath, cwd, platform as NodeJS.Platform, fallback)

		if (guarded) {
			expect(plan.cwd).toBe(fallback)
			expect(plan.notice).toContain("UNC")
			expect(plan.notice).toContain(cwd)
			expect(plan.notice).toContain(fallback)
		} else {
			expect(plan.cwd).toBe(cwd)
			expect(plan.notice).toBeUndefined()
		}
	})

	it("defaults the fallback to the OS temp directory and the platform to the host", () => {
		// Windows probe: the default-platform path only guards on win32.
		const originalPlatform = process.platform
		Object.defineProperty(process, "platform", { value: "win32" })

		try {
			const plan = resolveExecaSpawnCwd(CMD_SHELL, UNC_CWD)
			expect(plan.cwd).toBe(tmpdir())
			expect(plan.cwd).not.toBe(UNC_CWD)
			expect(plan.notice).toBeDefined()
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform })
		}
	})

	it("replaces a UNC temp fallback with a local directory and names it in the notice", () => {
		const UNC_FALLBACK = "\\\\server\\scratch"

		const plan = resolveExecaSpawnCwd(CMD_SHELL, UNC_CWD, "win32", UNC_FALLBACK)

		expect(isUncPath(plan.cwd)).toBe(false)
		expect(plan.cwd).not.toBe(UNC_FALLBACK)
		expect(plan.notice).toContain(UNC_CWD)
		expect(plan.notice).toContain(String(plan.cwd))
	})
})
