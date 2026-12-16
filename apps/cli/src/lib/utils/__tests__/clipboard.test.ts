import { EventEmitter } from "events"
import { Writable } from "stream"

import { spawn } from "child_process"
import type { ChildProcess } from "child_process"

import { copyTextToClipboard, getClipboardCommand } from "../clipboard.js"

vi.mock("child_process", () => ({
	spawn: vi.fn(),
}))

const mockSpawn = vi.mocked(spawn)

function fakeChild(): { child: ChildProcess; stdin: Writable; endSpy: ReturnType<typeof vi.fn> } {
	const child = new EventEmitter() as ChildProcess
	const endSpy = vi.fn()
	const stdin = new EventEmitter() as unknown as Writable
	;(stdin as unknown as Record<string, unknown>).end = endSpy
	child.stdin = stdin
	return { child, stdin, endSpy }
}

describe("getClipboardCommand", () => {
	it.each([
		["darwin", "pbcopy", []],
		["win32", "clip", []],
	] as const)("resolves %s to %s", (platform, command, args) => {
		expect(getClipboardCommand(platform, {})).toEqual({ command, args })
	})

	it("resolves linux under X11 to xclip with the clipboard selection", () => {
		expect(getClipboardCommand("linux", {})).toEqual({
			command: "xclip",
			args: ["-selection", "clipboard"],
		})
	})

	it("resolves linux under Wayland to wl-copy", () => {
		expect(getClipboardCommand("linux", { WAYLAND_DISPLAY: "wayland-0" })).toEqual({
			command: "wl-copy",
			args: [],
		})
	})

	it.each(["freebsd", "openbsd", "sunos", "aix"])("returns null for %s", (platform) => {
		expect(getClipboardCommand(platform as NodeJS.Platform, {})).toBeNull()
	})
})

describe("copyTextToClipboard", () => {
	beforeEach(() => {
		mockSpawn.mockReset()
	})

	it("writes the text to the spawned command's stdin and resolves true on exit 0", async () => {
		const { child, endSpy } = fakeChild()
		mockSpawn.mockReturnValue(child)
		const promise = copyTextToClipboard("the answer", "darwin")
		child.emit("close", 0)

		await expect(promise).resolves.toBe(true)
		expect(mockSpawn).toHaveBeenCalledWith("pbcopy", [], expect.any(Object))
		expect(endSpy).toHaveBeenCalledWith("the answer")
	})

	it("resolves false when the command exits non-zero", async () => {
		const { child } = fakeChild()
		mockSpawn.mockReturnValue(child)
		const promise = copyTextToClipboard("the answer", "darwin")
		child.emit("close", 1)

		await expect(promise).resolves.toBe(false)
	})

	it("resolves false when the command cannot be spawned", async () => {
		const { child } = fakeChild()
		mockSpawn.mockReturnValue(child)
		const promise = copyTextToClipboard("the answer", "linux")
		child.emit("error", new Error("ENOENT"))

		await expect(promise).resolves.toBe(false)
	})

	it("resolves false when stdin errors before close", async () => {
		const { child, stdin } = fakeChild()
		mockSpawn.mockReturnValue(child)
		const promise = copyTextToClipboard("the answer", "darwin")
		stdin.emit("error", new Error("EPIPE"))

		await expect(promise).resolves.toBe(false)
	})

	it("resolves false for a platform without a clipboard command", async () => {
		await expect(copyTextToClipboard("the answer", "freebsd")).resolves.toBe(false)
		expect(mockSpawn).not.toHaveBeenCalled()
	})
})
