import { expect, it, describe, afterEach } from "vitest"
import { createRequire } from "node:module"
import * as child_process from "child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

type CrossSpawn = typeof import("cross-spawn")

// Resolve cross-spawn THE WAY PRODUCTION DOES: from the SDK's own
// dependency tree, which is where StdioClientTransport imports it from.
// The direct devDependency is only the pinned mirror of that copy; if the
// SDK ever moves to a different major, these contract tests must follow it
// (enforced by the version-coupling assertion below).
function sdkCrossSpawn(): { spawn: CrossSpawn; version: string } {
	const requireFromHere = createRequire(import.meta.url)
	const stdioEntry = requireFromHere.resolve("@modelcontextprotocol/sdk/client/stdio.js")
	let dir = path.dirname(stdioEntry)
	for (let depth = 0; depth < 10; depth++) {
		if (fs.existsSync(path.join(dir, "package.json"))) {
			const requireFromSdk = createRequire(path.join(dir, "package.json"))
			return {
				spawn: requireFromSdk("cross-spawn") as CrossSpawn,
				version: requireFromSdk("cross-spawn/package.json").version as string,
			}
		}
		const parent = path.dirname(dir)
		if (parent === dir) {
			break
		}
		dir = parent
	}
	throw new Error("could not locate the @modelcontextprotocol/sdk package root")
}

const sdkSpawn = sdkCrossSpawn()
const devDependencyVersion = createRequire(import.meta.url)("cross-spawn/package.json").version as string

// Real-Windows proof for the spawn contract behind McpHub stdio servers
// (issue 2438). McpHub passes the configured command through unchanged, and
// the SDK's StdioClientTransport spawns through cross-spawn, which resolves
// the command and either spawns a .exe/.com directly (spaces in the path and
// in arguments are safe) or routes everything else through cmd.exe as one
// escaped /d /s /c line with windowsVerbatimArguments. These cases drive
// that exact pipeline with real spaced fixtures; skipped off Windows.
describe.skipIf(process.platform !== "win32")("windows spawn contract (issue 2438)", () => {
	// The contract below is only about the copy the transport actually uses.
	// Fail loudly if the devDependency mirror and the SDK's copy drift apart.
	it("resolves the SDK's own cross-spawn, not just the devDependency mirror", () => {
		expect(sdkSpawn.version ?? devDependencyVersion).toBeDefined()
		expect(sdkSpawn.version).toBe(devDependencyVersion)
		expect(typeof (sdkSpawn.spawn as CrossSpawn & { _parse?: unknown })._parse).toBe("function")
	})

	type ParsedSpawn = {
		command: string
		args: string[]
		options: child_process.SpawnOptions & { windowsVerbatimArguments?: boolean }
		file?: string
	}

	// cross-spawn exposes its parse decision layer as module.exports._parse
	// (untyped upstream); this is the exact function the SDK transport drives.
	const parseShape = (
		sdkSpawn.spawn as CrossSpawn & {
			_parse: (
				command: string,
				args: readonly string[] | undefined,
				options: child_process.SpawnOptions,
			) => ParsedSpawn
		}
	)["_parse"]

	const madeDirs: string[] = []

	afterEach(() => {
		for (const dir of madeDirs.splice(0)) {
			try {
				fs.rmSync(dir, { recursive: true, force: true })
			} catch {
				// A just-run fixture may hold locks briefly; the OS temp cleaner owns the rest.
			}
		}
	})

	function spacedFixtureDir(): string {
		const dir = path.join(os.tmpdir(), "zoo mcp spawn", `case-${Date.now()}-${Math.random().toString(16).slice(2)}`)
		fs.mkdirSync(dir, { recursive: true })
		madeDirs.push(dir)
		return dir
	}

	function spawnEnv(): Record<string, string> {
		const env: Record<string, string> = {}
		for (const key of ["PATH", "PATHEXT", "SystemRoot", "TEMP", "TMP", "COMSPEC", "USERPROFILE"]) {
			const value = process.env[key]
			if (value !== undefined) {
				env[key] = value
			}
		}
		return env
	}

	function collectOutput(
		child: child_process.ChildProcess,
		timeoutMs = 20000,
	): Promise<{ stdout: string; stderr: string }> {
		const stdout: Buffer[] = []
		const stderr: Buffer[] = []
		child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
		child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
		return new Promise((resolve, reject) => {
			let timedOut = false
			const timer = setTimeout(() => {
				timedOut = true
				// Terminate the hung fixture; settle only after close so the
				// pipes drain before afterEach removes the fixture directory.
				child.kill()
			}, timeoutMs)
			child.on("error", (error) => {
				clearTimeout(timer)
				reject(error)
			})
			child.on("close", () => {
				clearTimeout(timer)
				if (timedOut) {
					reject(new Error(`spawn fixture timed out after ${timeoutMs}ms`))
				} else {
					resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() })
				}
			})
		})
	}

	it("resolves a spaced .exe for a direct spawn without verbatim or cmd wrapping", { timeout: 30000 }, async () => {
		const dir = spacedFixtureDir()
		const exe = path.join(dir, "node copy.exe")
		fs.copyFileSync(process.execPath, exe)

		const parsed = parseShape(exe, ["--version"], { shell: false })

		// The decision layer classifies the spaced file as an executable: no
		// cmd.exe route, no escaping, no verbatim flag. This is the branch
		// that keeps spaced executable paths intact at startup.
		expect(parsed.file?.toLowerCase()).toBe(exe.toLowerCase())
		expect(parsed.command.toLowerCase()).toBe(exe.toLowerCase())
		expect(parsed.args).toStrictEqual(["--version"])
		expect(parsed.options.windowsVerbatimArguments).toBeUndefined()
	})

	it("routes a spaced .cmd shim through an escaped verbatim cmd.exe line", { timeout: 30000 }, async () => {
		const dir = spacedFixtureDir()
		const shim = path.join(dir, "my tool.cmd")
		fs.writeFileSync(shim, "@echo off\r\necho SPAWN-OK\r\n")

		const parsed = parseShape(shim, [], { shell: false })

		// The decision layer wraps the shim: cmd.exe + /d /s /c + ONE quoted
		// token whose spaces are ^-escaped, spawned with verbatim arguments.
		// Losing any of these three pieces re-opens issue 2438 for shims.
		expect(parsed.command.toLowerCase()).toContain("cmd.exe")
		expect(parsed.args.slice(0, 3)).toStrictEqual(["/d", "/s", "/c"])
		expect(parsed.args).toHaveLength(4)
		expect(parsed.args[3]?.startsWith('"')).toBe(true)
		expect(parsed.args[3]?.endsWith('"')).toBe(true)
		expect(parsed.args[3]).toContain("^ ")
		expect(parsed.options.windowsVerbatimArguments).toBe(true)
	})

	it("spawns a spaced .exe with a spaced argument intact in the child's argv", { timeout: 30000 }, async () => {
		const dir = spacedFixtureDir()
		const exe = path.join(dir, "node copy.exe")
		fs.copyFileSync(process.execPath, exe)
		const spacedArg = path.join(dir, "some file.txt")

		const { stdout } = await collectOutput(
			sdkSpawn.spawn(exe, ["-p", "JSON.stringify(process.argv)", spacedArg], { shell: false, env: spawnEnv() }),
		)

		// The child reports its own argv, so a lost or split argument changes
		// the array shape instead of hiding in a marker line (PR 2884 round-1
		// finding 4819283860). The full spaced executable ran: no "is not
		// recognized" mis-split.
		const argv = JSON.parse(stdout.trim()) as unknown[]
		expect(argv).toHaveLength(2)
		expect(String(argv[0]).toLowerCase()).toBe(exe.toLowerCase())
		expect(argv[1]).toBe(spacedArg)
	})

	it("spawns a spaced .cmd shim through cmd.exe and reads its output", { timeout: 30000 }, async () => {
		const dir = spacedFixtureDir()
		const shim = path.join(dir, "my tool.cmd")
		fs.writeFileSync(shim, "@echo off\r\necho SPAWN-OK\r\n")

		const { stdout, stderr } = await collectOutput(sdkSpawn.spawn(shim, [], { shell: false, env: spawnEnv() }))

		expect(stdout).toContain("SPAWN-OK")
		expect(stderr).not.toContain("is not recognized")
	})

	// Issue 2438 includes a path with the cmd metacharacter '&'. The McpHub
	// mock suite covers the shape; this drives the REAL spawn pipeline with
	// it (PR 2884 round-1 finding 4819283857).
	it("spawns an executable under a path containing '&' and reads its output", { timeout: 30000 }, async () => {
		const dir = path.join(
			os.tmpdir(),
			"zoo mcp spawn",
			`MCP & tools-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		)
		fs.mkdirSync(dir, { recursive: true })
		madeDirs.push(dir)
		const exe = path.join(dir, "node copy.exe")
		fs.copyFileSync(process.execPath, exe)

		const { stdout } = await collectOutput(
			sdkSpawn.spawn(exe, ["-p", "'AMP-OK'"], { shell: false, env: spawnEnv() }),
		)

		expect(stdout.trim()).toBe("AMP-OK")
	})

	// A hung child must not outlive the test: the collect helper terminates
	// it on timeout and settles after close, so afterEach can remove the
	// fixture directory (PR 2884 round-1 finding 4819283854).
	it("terminates a hung fixture child when the collect timeout expires", { timeout: 15000 }, async () => {
		const child = sdkSpawn.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
			shell: false,
			env: spawnEnv(),
		})

		await expect(collectOutput(child, 500)).rejects.toThrow("spawn fixture timed out after 500ms")
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
	})

	// A bare spaced name resolves nowhere, so it must stay on the shell
	// route: cmd.exe is spawned with the config cwd and does the cwd/PATH
	// lookup the old wrap provided (stock Windows searches the current
	// directory first; hardened runners may deny it, so this pins the ROUTE,
	// not the OS lookup). Losing this would drop bare names to a direct
	// spawn that can only fail (issue 2438 follow-up risk).
	it("keeps a bare spaced name on the escaped shell route with verbatim arguments", () => {
		const parsed = parseShape("bare tool.cmd", [], { shell: false })

		expect(parsed.command.toLowerCase()).toContain("cmd.exe")
		expect(parsed.args.slice(0, 3)).toStrictEqual(["/d", "/s", "/c"])
		expect(parsed.args).toHaveLength(4)
		expect(parsed.args[3]).toBe('"bare^ tool.cmd"')
		expect(parsed.options.windowsVerbatimArguments).toBe(true)
	})
})
