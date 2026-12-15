// pnpm --filter @roo-code/core test src/custom-tools/__tests__/custom-tool-registry.spec.ts

import fs from "fs"
import os from "os"
import path from "path"

import { type CustomToolDefinition, parametersSchema as z } from "@roo-code/types"

import { CustomToolRegistry, formatLoadFailures } from "../custom-tool-registry.js"

it.each([
	{ failed: [], expected: undefined },
	{ failed: [{ file: "a.ts", error: "x" }], expected: "a.ts: x" },
	{
		failed: [
			{ file: "a.ts", error: "x" },
			{ file: "b.ts", error: "y" },
		],
		expected: "a.ts: x\nb.ts: y",
	},
])("formatLoadFailures($failed)", ({ failed, expected }) => {
	expect(formatLoadFailures(failed)).toBe(expected)
})

describe("CustomToolRegistry", () => {
	let registry: CustomToolRegistry

	beforeEach(() => {
		registry = new CustomToolRegistry()
	})

	describe("cache location", () => {
		afterEach(() => vi.unstubAllGlobals())

		it.each([
			{ platform: "win32", uid: undefined, options: undefined, base: os.homedir(), suffix: "user" },
			{ platform: "linux", uid: 1234, options: undefined, base: os.tmpdir(), suffix: "1234" },
			{ platform: "win32", uid: undefined, options: {}, base: os.homedir(), suffix: "user" },
			{ platform: "linux", uid: 0, options: {}, base: os.tmpdir(), suffix: "0" },
			{ platform: "linux", uid: 1234, options: { cacheDir: "custom/cache" }, base: "", suffix: "" },
		])("uses the expected cache path for $platform/$uid/$options", ({ platform, uid, options, base, suffix }) => {
			vi.stubGlobal("process", { ...process, platform, getuid: uid === undefined ? undefined : () => uid })
			const instance = new CustomToolRegistry(options)
			expect(instance["cacheDir"]).toBe(
				path.resolve(options?.cacheDir ?? path.join(base, `dynamic-tools-cache-${suffix}`)),
			)
		})

		it.each(["custom/cache", "", os.homedir()])("rejects an explicit Windows cache root: %s", (cacheDir) => {
			vi.stubGlobal("process", { ...process, platform: "win32", getuid: undefined })
			expect(() => new CustomToolRegistry({ cacheDir })).toThrow(
				"Explicit custom tool cache paths are not supported on Windows",
			)
		})
	})

	// Check the validator directly because mkdir also rejects files used as directories.
	describe("cache path types", () => {
		beforeEach(() => vi.stubGlobal("process", { ...process, getuid: () => 1234 }))
		afterEach(() => {
			vi.restoreAllMocks()
			vi.unstubAllGlobals()
		})

		it.each([
			{ mode: 0o600, accepted: true },
			{ mode: 0o700, accepted: true },
			{ mode: 0o640, accepted: false },
			{ mode: 0o604, accepted: false },
		])("checks private file mode $mode", ({ mode, accepted }) => {
			const stat = fs.statSync(new URL(import.meta.url))
			stat.uid = process.getuid?.() ?? 0
			stat.mode = (stat.mode & ~0o777) | mode
			stat.nlink = 1
			vi.spyOn(fs, "lstatSync").mockReturnValue(stat)
			const validate = () => registry["validateCachePath"]("synthetic-cache-path", false)
			if (accepted) expect(validate).not.toThrow()
			else expect(validate).toThrow("Unsafe custom tool cache path: synthetic-cache-path")
		})

		it.each([
			{ directory: true, actualDirectory: true, actualFile: false, accepted: true },
			{ directory: false, actualDirectory: false, actualFile: true, accepted: true },
			{ directory: true, actualDirectory: false, actualFile: true, accepted: false },
			{ directory: false, actualDirectory: true, actualFile: false, accepted: false },
			{ directory: false, actualDirectory: false, actualFile: false, accepted: false },
		])(
			"validates filesystem type $directory/$actualDirectory/$actualFile",
			({ directory, actualDirectory, actualFile, accepted }) => {
				const stat = fs.statSync(new URL(import.meta.url))
				stat.uid = process.getuid?.() ?? 0
				stat.mode = 0o600
				stat.nlink = 1
				stat.isDirectory = () => actualDirectory
				stat.isFile = () => actualFile
				vi.spyOn(fs, "lstatSync").mockReturnValue(stat)
				const validate = () => registry["validateCachePath"]("synthetic-cache-path", directory)
				if (accepted) expect(validate).not.toThrow()
				else expect(validate).toThrow("Unsafe custom tool cache path: synthetic-cache-path")
			},
		)
	})

	describe("validation", () => {
		it("should accept a valid tool definition", () => {
			const validTool = {
				name: "valid_tool",
				description: "A valid tool",
				parameters: z.object({ name: z.string() }),
				execute: async () => "result",
			}

			expect(() => registry.register(validTool)).not.toThrow()
			expect(registry.has("valid_tool")).toBe(true)
		})

		it("should reject empty description", () => {
			const invalidTool = {
				name: "invalid_tool",
				description: "",
				parameters: z.object({}),
				execute: async () => "result",
			}

			expect(() => registry.register(invalidTool as CustomToolDefinition)).toThrow(/Invalid tool definition/)
		})

		it("should reject non-Zod parameters", () => {
			const invalidTool = {
				name: "bad_params_tool",
				description: "Tool with bad params",
				parameters: { foo: "bar" },
				execute: async () => "result",
			}

			expect(() => registry.register(invalidTool as unknown as CustomToolDefinition)).toThrow(
				/Invalid tool definition/,
			)
		})

		it("should allow missing parameters", () => {
			const toolWithoutParams = {
				name: "no_params_tool",
				description: "Tool without parameters",
				execute: async () => "result",
			}

			expect(() => registry.register(toolWithoutParams)).not.toThrow()
			expect(registry.has("no_params_tool")).toBe(true)
		})

		it("should reject empty name", () => {
			const invalidTool = {
				name: "",
				description: "Tool with empty name",
				execute: async () => "result",
			}

			expect(() => registry.register(invalidTool as CustomToolDefinition)).toThrow(/Invalid tool definition/)
		})

		it("should reject missing name", () => {
			const invalidTool = {
				description: "Tool without name",
				execute: async () => "result",
			}

			expect(() => registry.register(invalidTool as unknown as CustomToolDefinition)).toThrow(
				/Invalid tool definition/,
			)
		})
	})

	describe("register", () => {
		it("should register a valid tool", () => {
			const tool: CustomToolDefinition = {
				name: "test_tool",
				description: "Test tool",
				parameters: z.object({ input: z.string() }),
				execute: async (args: { input: string }) => `Processed: ${args.input}`,
			}

			registry.register(tool)

			expect(registry.has("test_tool")).toBe(true)
			expect(registry.size).toBe(1)
		})

		it("should throw for invalid tool definition", () => {
			const invalidTool = {
				name: "bad_tool",
				description: "",
				execute: async () => "result",
			}

			expect(() => registry.register(invalidTool as CustomToolDefinition)).toThrow(/Invalid tool definition/)
		})

		it("should overwrite existing tool with same id", () => {
			const tool1: CustomToolDefinition = {
				name: "tool",
				description: "First version",
				execute: async () => "v1",
			}

			const tool2: CustomToolDefinition = {
				name: "tool",
				description: "Second version",
				execute: async () => "v2",
			}

			registry.register(tool1)
			registry.register(tool2)

			expect(registry.size).toBe(1)
			expect(registry.get("tool")?.description).toBe("Second version")
		})
	})

	describe("unregister", () => {
		it("should remove a registered tool", () => {
			registry.register({
				name: "tool",
				description: "Test",
				execute: async () => "result",
			})

			const result = registry.unregister("tool")

			expect(result).toBe(true)
			expect(registry.has("tool")).toBe(false)
		})

		it("should return false for non-existent tool", () => {
			const result = registry.unregister("nonexistent")
			expect(result).toBe(false)
		})
	})

	describe("get", () => {
		it("should return registered tool", () => {
			registry.register({
				name: "my_tool",
				description: "My tool",
				execute: async () => "result",
			})

			const tool = registry.get("my_tool")

			expect(tool).toBeDefined()
			expect(tool?.name).toBe("my_tool")
			expect(tool?.description).toBe("My tool")
		})

		it("should return undefined for non-existent tool", () => {
			expect(registry.get("nonexistent")).toBeUndefined()
		})
	})

	describe("list", () => {
		it("should return all tool IDs", () => {
			registry.register({ name: "tool_a", description: "A", execute: async () => "a" })
			registry.register({ name: "tool_b", description: "B", execute: async () => "b" })
			registry.register({ name: "tool_c", description: "C", execute: async () => "c" })

			const ids = registry.list()

			expect(ids).toHaveLength(3)
			expect(ids).toContain("tool_a")
			expect(ids).toContain("tool_b")
			expect(ids).toContain("tool_c")
		})

		it("should return empty array when no tools registered", () => {
			expect(registry.list()).toEqual([])
		})
	})

	describe("getAll", () => {
		it("should return all tools as array", () => {
			registry.register({ name: "tool1", description: "Tool 1", execute: async () => "1" })
			registry.register({ name: "tool2", description: "Tool 2", execute: async () => "2" })

			const all = registry.getAll()

			expect(all).toHaveLength(2)
			expect(all.find((t) => t.name === "tool1")?.description).toBe("Tool 1")
			expect(all.find((t) => t.name === "tool2")?.description).toBe("Tool 2")
		})
	})

	describe("clear", () => {
		it("should remove all registered tools", () => {
			registry.register({ name: "tool1", description: "1", execute: async () => "1" })
			registry.register({ name: "tool2", description: "2", execute: async () => "2" })

			expect(registry.size).toBe(2)

			registry.clear()

			expect(registry.size).toBe(0)
			expect(registry.list()).toEqual([])
		})
	})
})
