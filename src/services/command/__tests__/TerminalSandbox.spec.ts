import { describe, expect, it } from "vitest"

import {
	detectSandboxBackend,
	formatSandboxFailureHint,
	prepareSandboxedCommand,
	singleQuoteShell,
} from "../TerminalSandbox"

describe("TerminalSandbox", () => {
	it("detects bwrap on linux, sandbox-exec on darwin, and guard on win32", () => {
		expect(detectSandboxBackend("linux", "/usr/bin", (p) => p === "/usr/bin/bwrap")).toBe("bwrap")
		expect(detectSandboxBackend("darwin", "/usr/bin", (p) => p === "/usr/bin/sandbox-exec")).toBe("sandbox-exec")
		expect(detectSandboxBackend("win32", "C:\\Windows\\System32", () => true)).toBe("guard")
		expect(detectSandboxBackend("linux", "/usr/bin", () => false)).toBe("guard")
	})

	it("wraps linux commands in bwrap with workspace writable, secrets masked, and optional network unsharing", () => {
		const existingPaths = new Set([
			"/usr/bin/bwrap",
			"/bin/bash",
			"/tmp",
			"/home/dev/.cache",
			"/home/dev/.ssh",
			"/home/dev/.netrc",
		])
		const res = prepareSandboxedCommand("pnpm test && echo 'ok'", {
			enabled: true,
			allowNetwork: false,
			cwd: "/home/dev/project",
			platform: "linux",
			homeDir: "/home/dev",
			envPath: "/usr/bin",
			shellPath: "/bin/bash",
			pathExists: (p) => existingPaths.has(p),
			isDir: (p) => existingPaths.has(p) && p !== "/home/dev/.netrc",
		})

		expect(res.backend).toBe("bwrap")
		expect(res.displayCommand).toBe("pnpm test && echo 'ok'")
		expect(res.wrappedCommand).toContain("bwrap --ro-bind / /")
		expect(res.wrappedCommand).toContain("--bind /home/dev/project /home/dev/project")
		expect(res.wrappedCommand).toContain("--tmpfs /home/dev/.ssh")
		expect(res.wrappedCommand).toContain("--ro-bind /dev/null /home/dev/.netrc")
		expect(res.wrappedCommand).toContain("--bind /home/dev/.cache /home/dev/.cache")
		expect(res.wrappedCommand).toContain("--unshare-net")
		expect(res.wrappedCommand).toContain(singleQuoteShell("pnpm test && echo 'ok'"))
	})

	it("wraps macOS commands in sandbox-exec SBPL profile", () => {
		const existingPaths = new Set(["/usr/bin/sandbox-exec", "/bin/zsh", "/home/dev/.ssh"])
		const res = prepareSandboxedCommand("npm test", {
			enabled: true,
			allowNetwork: true,
			cwd: "/Users/dev/app",
			platform: "darwin",
			homeDir: "/home/dev",
			shellPath: "/bin/zsh",
			pathExists: (p) => existingPaths.has(p),
			isDir: (p) => p === "/home/dev/.ssh",
		})

		expect(res.backend).toBe("sandbox-exec")
		expect(res.wrappedCommand).toContain("/usr/bin/sandbox-exec -p ")
		expect(res.wrappedCommand).toContain('(deny file-write* (subpath "/"))')
		expect(res.wrappedCommand).toContain('(subpath "/Users/dev/app")')
		expect(res.wrappedCommand).toContain('(deny file-read* (subpath "/home/dev/.ssh"))')
		expect(res.wrappedCommand).not.toContain("(deny network*)")
	})

	it("flags sensitive path / system commands for confirmation on all platforms including Windows guard", () => {
		const sshRead = prepareSandboxedCommand("type %USERPROFILE%\\.ssh\\id_rsa", {
			enabled: true,
			allowNetwork: true,
			cwd: "C:\\work\\repo",
			platform: "win32",
		})
		expect(sshRead.backend).toBe("guard")
		expect(sshRead.requiresConfirmation).toBe(true)

		const normalCmd = prepareSandboxedCommand("pnpm test", {
			enabled: true,
			allowNetwork: true,
			cwd: "C:\\work\\repo",
			platform: "win32",
		})
		expect(normalCmd.requiresConfirmation).toBe(false)
		expect(normalCmd.wrappedCommand).toBe("pnpm test")
	})

	it("returns bypass result when disabled and appends failure hint on sandbox EROFS errors", () => {
		const disabled = prepareSandboxedCommand("ls", {
			enabled: false,
			allowNetwork: false,
			cwd: "/work",
		})
		expect(disabled.backend).toBe("disabled")
		expect(disabled.wrappedCommand).toBe("ls")

		expect(formatSandboxFailureHint("touch: cannot touch '/etc/foo': Read-only file system", "bwrap")).toContain(
			"Terminal Sandbox (bwrap)",
		)
		expect(formatSandboxFailureHint("normal test error", "bwrap")).toBe("")
	})
})
