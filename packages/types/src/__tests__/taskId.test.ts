import { assertSafeTaskId, isSafeTaskId } from "../taskId.js"

describe("isSafeTaskId", () => {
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
		"a\0b",
		" lead",
		"trail ",
		"..x",
		".hidden",
		"_staging_abc",
	])("rejects unsafe task id %j", (id) => {
		expect(isSafeTaskId(id)).toBe(false)
	})

	it("rejects a boolean-style dot start on both platforms", () => {
		expect(isSafeTaskId(".config")).toBe(false)
		expect(isSafeTaskId("..hidden")).toBe(false)
	})
})

describe("assertSafeTaskId", () => {
	it("does not throw for a safe id", () => {
		expect(() => assertSafeTaskId("task-1")).not.toThrow()
	})

	it.each(["", "..", "../secret", "a/b", "a\\b", ".hidden", "_staging_x"])("throws for unsafe id %j", (id) => {
		expect(() => assertSafeTaskId(id)).toThrow()
	})
})
