// npx vitest run utils/__tests__/handleRead.spec.ts

import type { BigIntStats } from "fs"

import { readThroughHandle } from "../handleRead"

vi.mock("fs/promises", () => ({
	open: vi.fn(),
}))

const fsPromises = await import("fs/promises")
// Typed loosely because FileHandle carries an overload set these doubles do not implement;
// the rows only ever ask what the handle answered with.
const mockedFsOpen = vi.mocked(fsPromises.open) as unknown as ReturnType<typeof vi.fn>

interface HandleDouble {
	stat: ReturnType<typeof vi.fn>
	readFile: ReturnType<typeof vi.fn>
	close: ReturnType<typeof vi.fn>
}

function makeHandle(opts: { identity: unknown; bytes: unknown; readError?: Error }): HandleDouble {
	return {
		stat: vi.fn().mockResolvedValue(opts.identity),
		readFile: vi
			.fn()
			.mockImplementation(() => (opts.readError ? Promise.reject(opts.readError) : Promise.resolve(opts.bytes))),
		close: vi.fn().mockResolvedValue(undefined),
	}
}

const identityOf = (ino: bigint, size: bigint): BigIntStats =>
	({
		dev: 7n,
		ino,
		size,
		mtimeNs: 1_700_000_000_000_000_000n,
		ctimeNs: 1_700_000_000_000_000_001n,
	}) as unknown as BigIntStats

describe("readThroughHandle", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("names the file the handle read from rather than the one the path spelled", async () => {
		// Thread 4558320078: the point of taking the identity here is that the open decided
		// which file the bytes came from. The path said A; the handle is bound to B.
		const handle = makeHandle({ identity: identityOf(9n, 15n), bytes: Buffer.from("content from B\n") })
		mockedFsOpen.mockImplementation(() => Promise.resolve(handle))

		const result = await readThroughHandle("/workspace/link-to-A")

		expect(mockedFsOpen).toHaveBeenCalledWith("/workspace/link-to-A", "r")
		expect(String(result.bytes)).toBe("content from B\n")
		expect(result.identity).toBeDefined()
		expect(result.identity!.ino).toBe(9n)
		expect(handle.close).toHaveBeenCalledTimes(1)
	})

	it("hands the requested encoding to the handle and returns text", async () => {
		const handle = makeHandle({ identity: identityOf(9n, 15n), bytes: "content from B\n" })
		mockedFsOpen.mockImplementation(() => Promise.resolve(handle))

		const result = await readThroughHandle("/workspace/thing.txt", "utf-8")

		expect(handle.readFile).toHaveBeenCalledWith({ encoding: "utf-8" })
		expect(result.bytes).toBe("content from B\n")
		expect(result.identity!.ino).toBe(9n)
	})

	it("still delivers the bytes when the handle cannot answer for itself", async () => {
		// A failed identity read withholds the observation, not the read.
		const handle = makeHandle({ identity: undefined, bytes: Buffer.from("bytes anyway\n") })
		handle.stat.mockRejectedValue(new Error("EACCES: permission denied"))
		mockedFsOpen.mockImplementation(() => Promise.resolve(handle))

		const result = await readThroughHandle("/workspace/thing.txt")

		expect(String(result.bytes)).toBe("bytes anyway\n")
		expect(result.identity).toBeUndefined()
		expect(handle.close).toHaveBeenCalledTimes(1)
	})

	it("propagates the open's own failure and closes nothing that was never opened", async () => {
		// The rejection a reader used to get from readFile: an ENOENT naming the path, from
		// the call that could not open it. A row that swaps open for readFile changes nothing
		// about what the reader is told.
		const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/x/miss.txt'"), {
			code: "ENOENT",
		})
		mockedFsOpen.mockImplementation(() => Promise.reject(enoent))

		await expect(readThroughHandle("/x/miss.txt")).rejects.toThrow(/no such file or directory/)
	})

	it("releases the handle when the read itself fails", async () => {
		const readError = new Error("EISDIR: is a directory, read")
		const handle = makeHandle({ identity: identityOf(9n, 4096n), bytes: undefined, readError })
		mockedFsOpen.mockImplementation(() => Promise.resolve(handle))

		await expect(readThroughHandle("/workspace/directory")).rejects.toThrow(/is a directory/)

		expect(handle.stat).toHaveBeenCalledWith({ bigint: true })
		expect(handle.close).toHaveBeenCalledTimes(1)
	})
})
