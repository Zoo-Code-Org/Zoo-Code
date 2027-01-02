import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"

import * as fileLock from "../../../utils/fileLock"

import {
	artifactFileName,
	releaseClosedCapture,
	flushArtifactRegistrations,
	listCommandOutputs,
	registerCommandOutput,
} from "../commandOutputArtifacts"

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>()
	return { ...actual, link: vi.fn(actual.link), copyFile: vi.fn(actual.copyFile), writeFile: vi.fn(actual.writeFile) }
})

describe("task command output references", () => {
	let directory: string
	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-artifact-"))
	})
	afterEach(async () => {
		await fs.rm(directory, { recursive: true, force: true })
	})

	it.each(["list", "dispose"])("removes dead captures on %s while retaining live captures", async (operation) => {
		const files = [
			"cmd-1." + process.pid + ".partial",
			"cmd-2." + (process.pid + 1) + ".partial",
			"cmd-3." + (process.pid + 2) + ".partial",
			"cmd-4.txt",
		]
		for (const file of files) await fs.writeFile(path.join(directory, file), "output")
		const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			expect(signal).toBe(0)
			throw Object.assign(new Error("probe"), { code: pid === process.pid + 1 ? "ESRCH" : "EPERM" })
		})
		try {
			if (operation === "list") expect(await listCommandOutputs(directory)).toEqual(["cmd-4.txt"])
			else await flushArtifactRegistrations(directory)
			expect(probe).not.toHaveBeenCalledWith(process.pid, 0)
			expect((await fs.readdir(directory)).sort()).toEqual([files[0], files[2], files[3]].sort())
		} finally {
			probe.mockRestore()
		}
	})

	it("lists a closed fallback while its publisher remains alive", async () => {
		const file = "cmd-124." + process.pid + ".fallback"
		await fs.writeFile(path.join(directory, file), "capture")
		expect(artifactFileName(file)).toBe(file)
		expect(await listCommandOutputs(directory)).toEqual([file])
	})
	it("does not advertise a temporary reference before publication", async () => {
		const name = "cmd-124." + process.pid + ".ready"
		const file = path.join(directory, name)
		await fs.writeFile(file, "preserved")
		expect(await listCommandOutputs(directory)).toEqual([])
		expect(releaseClosedCapture("bad.ready")).toBe(false)
		expect(releaseClosedCapture("cmd-124." + process.pid + ".partial")).toBe(false)
		expect(releaseClosedCapture("cmd-124." + process.pid + ".ready.bak")).toBe(false)
		expect(releaseClosedCapture("cmd-124." + (process.pid + 1) + ".ready")).toBe(false)
		expect(releaseClosedCapture(file)).toBe(true)
		expect(await listCommandOutputs(directory)).toEqual([name])
		const id = await registerCommandOutput(directory, { file, move: true })
		expect(await listCommandOutputs(directory)).toEqual([id])
		expect(await fs.readFile(path.join(directory, artifactFileName(id)!), "utf8")).toBe("preserved")
	})
	it("lists only the fallback when a Windows lock prevented unlinking its staging name", async () => {
		const base = "cmd-321.23"
		await fs.writeFile(path.join(directory, base + ".ready"), "complete")
		await fs.link(path.join(directory, base + ".ready"), path.join(directory, base + ".fallback"))
		const probe = vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("gone"), { code: "ESRCH" })
		})
		try {
			expect(await listCommandOutputs(directory)).toEqual([base + ".fallback"])
		} finally {
			probe.mockRestore()
		}
	})
	it("distinguishes distinct 64-bit inode values that collide numerically", async () => {
		await fs.writeFile(path.join(directory, "output-1.txt"), "first")
		await fs.writeFile(path.join(directory, "output-2.txt"), "second")
		const realStat = await vi
			.importActual<typeof import("node:fs/promises")>("node:fs/promises")
			.then((m) => m.stat)
		const stat = vi.spyOn(fs, "stat").mockImplementation(async (file, options) => {
			const stats = await realStat(file as string)
			const bigintIno = file === path.join(directory, "output-1.txt") ? 9007199254740992n : 9007199254740993n
			// Numeric stats round both values to the same number, so a missing
			// `{ bigint: true }` option must collapse the two identities.
			return {
				...stats,
				dev: options?.bigint ? 1n : 1,
				ino: options?.bigint ? bigintIno : Number(bigintIno),
				mtimeNs: options?.bigint ? 1n : 1,
				isFile: () => true,
			} as never
		})
		try {
			expect(await listCommandOutputs(directory)).toEqual(["output-1", "output-2"])
			expect(stat).toHaveBeenCalledTimes(2)
			for (const call of stat.mock.calls) expect(call[1]).toEqual({ bigint: true })
		} finally {
			stat.mockRestore()
		}
	})

	it("lists a hard-linked legacy name only once when it duplicates a short reference", async () => {
		const short = path.join(directory, "output-1.txt")
		await fs.writeFile(short, "complete")
		await fs.link(short, path.join(directory, "cmd-456.txt"))
		expect(await listCommandOutputs(directory)).toEqual(["output-1"])
	})

	it("keeps complete captures available if registration was interrupted before the host restarted", async () => {
		const completed = "cmd-123." + (process.pid + 1) + ".ready"
		await fs.writeFile(path.join(directory, completed), "retained")
		await fs.writeFile(path.join(directory, "cmd-123.partial"), "still writing")
		const probe = vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("gone"), { code: "ESRCH" })
		})
		try {
			await flushArtifactRegistrations(directory)
			expect(await listCommandOutputs(directory)).toEqual([completed])
		} finally {
			probe.mockRestore()
		}
		expect(artifactFileName(completed)).toBe(completed)
		expect(artifactFileName("cmd-123.partial")).toBeUndefined()
		expect(await fs.readFile(path.join(directory, completed), "utf8")).toBe("retained")
	})
	it("does not recreate a removed task directory when the staged file is gone", async () => {
		const taskDir = path.join(directory, "task")
		const outputDir = path.join(taskDir, "command-output")
		await fs.mkdir(outputDir, { recursive: true })
		const file = path.join(outputDir, ".pending.txt")
		await fs.writeFile(file, "late output")
		await fs.rm(taskDir, { recursive: true })
		const lock = vi.spyOn(fileLock, "withFileLock")
		try {
			await expect(registerCommandOutput(outputDir, { file, move: true })).rejects.toMatchObject({
				code: "ENOENT",
			})
			await expect(fs.stat(taskDir)).rejects.toMatchObject({ code: "ENOENT" })
			expect(lock).not.toHaveBeenCalled()
		} finally {
			lock.mockRestore()
		}
	})

	it("can discover output after a restart on either side of registration", async () => {
		const file = path.join(directory, "cmd-125.txt")
		await fs.writeFile(file, "complete output")
		expect(await listCommandOutputs(directory)).toEqual(["cmd-125.txt"])
		const id = await registerCommandOutput(directory, { file, move: true })
		expect(await listCommandOutputs(directory)).toEqual([id])
		expect(await fs.readFile(path.join(directory, artifactFileName(id)!), "utf8")).toBe("complete output")
	})
	it("allocates distinct short references concurrently without replacing output", async () => {
		const saves = Array.from({ length: 12 }, (_, i) => registerCommandOutput(directory, { content: `result ${i}` }))
		await flushArtifactRegistrations(directory)
		const ids = await Promise.all(saves)
		expect(new Set(ids).size).toBe(12)
		for (const [i, id] of ids.entries()) {
			expect(await fs.readFile(path.join(directory, `${id}.txt`), "utf8")).toBe(`result ${i}`)
		}
		expect(new Set(await listCommandOutputs(directory))).toEqual(new Set(ids))
	})

	it("keeps legacy files readable and references stable across fresh registrations", async () => {
		const source = path.join(directory, "cmd-1794879311931321565.txt")
		await fs.writeFile(source, "full output")
		expect(await registerCommandOutput(directory, { file: source })).toBe("output-1")
		await flushArtifactRegistrations(directory)
		expect(await fs.readFile(path.join(directory, "output-1.txt"), "utf8")).toBe("full output")
		expect(await fs.readFile(source, "utf8")).toBe("full output")
		expect(await registerCommandOutput(directory, { content: "next" })).toBe("output-2")
	})

	it("moves a newly finished artifact without publishing a duplicate legacy reference", async () => {
		const source = path.join(directory, ".cmd-123.tmp")
		await fs.writeFile(source, "complete background output")
		await fs.writeFile(path.join(directory, "cmd-456.txt"), "older saved output")
		expect(await listCommandOutputs(directory)).toEqual(["cmd-456.txt"])
		const id = await registerCommandOutput(directory, { file: source, move: true })
		expect(await listCommandOutputs(directory)).toEqual(expect.arrayContaining([id, "cmd-456.txt"]))
		expect(await listCommandOutputs(directory)).toHaveLength(2)
		expect(await fs.readFile(path.join(directory, artifactFileName(id)!), "utf8")).toBe(
			"complete background output",
		)
		await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it("lists legacy and short references together and ignores unrelated files", async () => {
		await fs.writeFile(path.join(directory, "cmd-456.txt"), "second")
		await fs.writeFile(path.join(directory, "cmd-123.txt"), "first")
		await fs.writeFile(path.join(directory, "cmd-999.partial"), "in flight")
		await fs.writeFile(path.join(directory, "output-10.txt"), "tenth")
		await fs.writeFile(path.join(directory, "output-2.txt"), "second short output")
		await fs.writeFile(path.join(directory, "notes.txt"), "unrelated")
		const order = ["cmd-123.txt", "output-2.txt", "output-10.txt", "cmd-456.txt"]
		for (const [index, file] of order.entries()) {
			const time = new Date(1_700_000_000_000 + index * 1000)
			await fs.utimes(path.join(directory, file), time, time)
		}
		expect(await listCommandOutputs(directory)).toEqual(["cmd-123.txt", "output-2", "output-10", "cmd-456.txt"])
		expect(await listCommandOutputs(path.join(directory, "missing"))).toEqual([])
	})

	it("reports a failed registration and permits a later retry", async () => {
		const registration = registerCommandOutput(directory, { file: path.join(directory, "absent.txt") })
		const failure = expect(registration).rejects.toMatchObject({ code: "ENOENT" })
		await expect(flushArtifactRegistrations(directory)).rejects.toMatchObject({ code: "ENOENT" })
		await failure
		expect(await registerCommandOutput(directory, { content: "retry" })).toBe("output-1")
		await flushArtifactRegistrations(directory)
		expect(await fs.readFile(path.join(directory, "output-1.txt"), "utf8")).toBe("retry")
	})

	it("keeps the source private when linking is denied", async () => {
		const source = path.join(directory, "source")
		await fs.writeFile(source, "original")
		const copy = vi.mocked(fs.copyFile).mockClear()
		vi.mocked(fs.link).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }))
		await expect(registerCommandOutput(directory, { file: source })).rejects.toMatchObject({ code: "EACCES" })
		expect(copy).not.toHaveBeenCalled()
		expect(await fs.readdir(directory)).toEqual(["source"])
		expect(await fs.readFile(source, "utf8")).toBe("original")
	})

	it.each(["ENOTSUP", "EPERM", "EXDEV"])("falls back to a complete copy for %s", async (code) => {
		const copy = vi.mocked(fs.copyFile).mockClear()
		const source = path.join(directory, "cmd-123.txt")
		await fs.writeFile(source, "portable output")
		vi.mocked(fs.link).mockRejectedValueOnce(Object.assign(new Error("not supported"), { code }))
		expect(await registerCommandOutput(directory, { file: source })).toBe("output-1")
		expect(copy).toHaveBeenCalledWith(source, expect.stringMatching(/\.tmp$/))
		expect(await fs.readFile(source, "utf8")).toBe("portable output")
		expect(await fs.readFile(path.join(directory, "output-1.txt"), "utf8")).toBe("portable output")
	})

	it.each(["copy", "write"] as const)("does not publish partial output when %s fails", async (kind) => {
		const source = path.join(directory, "legacy-source")
		await fs.writeFile(source, "complete")
		await registerCommandOutput(directory, { content: "prior" })
		const realFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
		const failure = new Error("disk full")
		let markPartial!: () => void
		let finishWrite!: () => void
		const partialWritten = new Promise<void>((resolve) => {
			markPartial = resolve
		})
		const writePending = new Promise<void>((resolve) => {
			finishWrite = resolve
		})
		const failAfterPartial = async (dest: Parameters<typeof realFs.writeFile>[0]) => {
			await realFs.writeFile(dest, "partial")
			markPartial()
			await writePending
			throw failure
		}
		if (kind === "copy") {
			vi.mocked(fs.link).mockRejectedValueOnce(Object.assign(new Error("not supported"), { code: "EPERM" }))
			vi.mocked(fs.copyFile).mockImplementationOnce((_source, dest) => failAfterPartial(dest))
		} else {
			vi.mocked(fs.writeFile).mockImplementationOnce(failAfterPartial)
		}
		const payload = kind === "copy" ? { file: source } : { content: "next" }
		const rejected = expect(registerCommandOutput(directory, payload)).rejects.toBe(failure)
		await partialWritten
		expect(await listCommandOutputs(directory)).toEqual(["output-1"])
		finishWrite()
		await rejected
		expect(await listCommandOutputs(directory)).toEqual(["output-1"])
		expect((await fs.readdir(directory)).sort()).toEqual(["legacy-source", "output-1.txt"])
		expect(await registerCommandOutput(directory, payload)).toBe("output-2")
	})

	it("accepts only task-local filenames", () => {
		for (const id of ["../output-1", "output-1/else", "output-0", "output--1", "C:\\secret", "output-1.txt.bak"]) {
			expect(artifactFileName(id)).toBeUndefined()
		}
		expect(artifactFileName("output-2")).toBe("output-2.txt")
		expect(artifactFileName("cmd-1794879311931321565.txt")).toBe("cmd-1794879311931321565.txt")
	})
})
