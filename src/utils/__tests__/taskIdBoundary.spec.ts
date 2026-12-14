import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { isSafeTaskId } from "../../../packages/types/src/taskId"
import { getTaskDirectoryPath } from "../storage"

vi.mock("vscode", () => ({
	workspace: {
		getConfiguration: vi.fn().mockReturnValue({
			get: vi.fn().mockReturnValue(""),
		}),
	},
	window: {},
}))

describe("isSafeTaskId (LIFE-GAP-019)", () => {
	it.each([
		"0192a3b4-1111-7000-8000-000000000001",
		"1700000000000",
		"task-1",
		"a",
		"ABC123",
		"my_task-2.test",
		"a..b",
		"task:1",
	])("accepts safe task id %s", (id) => {
		expect(isSafeTaskId(id)).toBe(true)
	})

	it.each([
		"",
		".",
		"..",
		"../secret",
		"a/b",
		"a\\b",
		"/abs",
		"C:\\win",
		"a\x00b",
		" lead",
		"trail ",
		"..x",
		".hidden",
		"_staging_abc",
	])("rejects unsafe task id %j", (id) => {
		expect(isSafeTaskId(id)).toBe(false)
	})
})

describe("getTaskDirectoryPath (LIFE-GAP-019)", () => {
	let base: string

	beforeEach(async () => {
		base = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-1691-storage-"))
	})

	afterEach(async () => {
		await fs.rm(base, { recursive: true, force: true })
	})

	it("builds the task directory for a safe id", async () => {
		const dir = await getTaskDirectoryPath(base, "task-1")
		expect(dir).toBe(path.join(base, "tasks", "task-1"))
	})

	it.each(["../escape", "a/b", "a\\b", "..", ".", ""])("rejects unsafe task id %j before mkdir", async (id) => {
		await expect(getTaskDirectoryPath(base, id)).rejects.toThrow()
		const escaped = path.join(base, "tasks", "..", "escape")
		await expect(fs.stat(escaped)).rejects.toThrow()
	})
})
