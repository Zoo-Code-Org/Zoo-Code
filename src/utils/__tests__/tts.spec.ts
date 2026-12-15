import childProcess from "node:child_process"
import { Duplex, PassThrough } from "node:stream"

import { playTts, setTtsEnabled } from "../tts"

describe.skipIf(process.platform !== "linux")("Festival speech input", () => {
	afterEach(() => {
		setTtsEnabled(false)
		vi.restoreAllMocks()
	})

	it.each([
		["Café\nNext line", "Café\nNext line"],
		['File "notes" and C:\\new\\', String.raw`File \"notes\" and C:\\new\\`],
		['A backslash before a quote: \\"', String.raw`A backslash before a quote: \\\"`],
	])("keeps %j inside the Festival string literal", async (text, expectedLiteral) => {
		let input = ""
		const stdin = new Duplex({
			read: () => undefined,
			write(chunk: Buffer, _encoding, callback) {
				input += chunk.toString("utf8")
				callback()
			},
		})
		const stderr = new PassThrough()
		const child = Object.assign(new childProcess.ChildProcess(), { stdin, stderr })
		stdin.once("finish", () => child.emit("exit", 0, null))
		const spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(child)

		setTtsEnabled(true)
		await playTts(text)

		expect(spawn).toHaveBeenCalledWith("festival", ["--pipe"], {})
		expect(input.slice(input.indexOf("(SayText "))).toBe(`(SayText "${expectedLiteral}")`)
	})
})
