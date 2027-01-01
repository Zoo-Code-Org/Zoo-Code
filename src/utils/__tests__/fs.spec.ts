// node src/node_modules/vitest/vitest.mjs run utils/__tests__/fs.spec.ts

import path from "path"

import fs from "fs/promises"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { createDirectoriesForFile } from "../fs"

vi.mock("fs/promises", () => ({
	default: { access: vi.fn(), mkdir: vi.fn(), rmdir: vi.fn() },
}))

// One missing chain a/b/c/d under an existing a: the rollback then has three created
// directories to unwind, so its order is observable.
const filePath = path.join("a", "b", "c", "d", "file.txt")
const dirD = path.dirname(filePath)
const dirC = path.dirname(dirD)
const dirB = path.dirname(dirC)
const rootA = path.dirname(dirB)

function existingRootOnly(): void {
	vi.mocked(fs.access).mockImplementation(async (target) => {
		if (String(target) === rootA) {
			return
		}
		throw new Error("does not exist")
	})
}

function mkdirFailsOn(target: string, error: Error): void {
	vi.mocked(fs.mkdir).mockImplementation(async (dir) => {
		if (String(dir) === target) {
			throw error
		}
		return undefined
	})
}

describe("createDirectoriesForFile", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		existingRootOnly()
	})

	it("creates every missing directory from the top down and returns them", async () => {
		const mkdirOrder: string[] = []
		vi.mocked(fs.mkdir).mockImplementation(async (dir) => {
			mkdirOrder.push(String(dir))
			return undefined
		})

		await expect(createDirectoriesForFile(filePath)).resolves.toEqual([dirB, dirC, dirD])

		expect(mkdirOrder).toEqual([dirB, dirC, dirD])
		expect(fs.rmdir).not.toHaveBeenCalled()
	})

	it("removes the directories it created deepest-first when a later mkdir fails", async () => {
		const mkdirError = new Error("mkdir denied")
		const rmdirOrder: string[] = []
		mkdirFailsOn(dirD, mkdirError)
		vi.mocked(fs.rmdir).mockImplementation(async (dir) => {
			rmdirOrder.push(String(dir))
		})

		await expect(createDirectoriesForFile(filePath)).rejects.toThrow("mkdir denied")

		// Only dirB and dirC were created, and the deepest must go first: a parent rmdir
		// over a non-empty directory would fail and leave the child behind.
		expect(rmdirOrder).toEqual([dirC, dirB])
	})

	it("keeps removing the rest when one removal fails", async () => {
		mkdirFailsOn(dirD, new Error("mkdir denied"))
		const rmdirCalls: string[] = []
		vi.mocked(fs.rmdir).mockImplementation(async (dir) => {
			rmdirCalls.push(String(dir))
			if (String(dir) === dirC) {
				throw new Error("rmdir denied")
			}
		})

		await expect(createDirectoriesForFile(filePath)).rejects.toThrow("mkdir denied")

		expect(rmdirCalls).toEqual([dirC, dirB])
	})

	it("surfaces the mkdir failure, never the removal failure", async () => {
		mkdirFailsOn(dirD, new Error("mkdir denied"))
		vi.mocked(fs.rmdir).mockRejectedValue(new Error("rmdir denied"))

		await expect(createDirectoriesForFile(filePath)).rejects.toThrow("mkdir denied")

		expect(fs.rmdir).toHaveBeenCalledTimes(2)
	})

	it("removes nothing when the first directory could not be created", async () => {
		vi.mocked(fs.mkdir).mockRejectedValue(new Error("mkdir denied"))

		await expect(createDirectoriesForFile(filePath)).rejects.toThrow("mkdir denied")

		expect(fs.rmdir).not.toHaveBeenCalled()
	})
})
