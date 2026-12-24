import { describe, expect, it } from "vitest"

import {
	projectClineMessageForRemote,
	projectClineMessagesForSnapshot,
	REMOTE_MESSAGE_ARRAY_MAX_ITEMS,
	REMOTE_MESSAGE_IMAGE_MAX_CHARS,
	REMOTE_MESSAGE_IMAGE_MAX_COUNT,
	REMOTE_MESSAGE_JSON_MAX_CHARS,
	REMOTE_MESSAGE_TEXT_MAX_CHARS,
	REMOTE_SNAPSHOT_MAX_CHARS,
	REMOTE_SNAPSHOT_MAX_MESSAGES,
} from "../projectMessage.js"

describe("projectClineMessageForRemote", () => {
	it("truncates oversized tool diff payloads while keeping path metadata", () => {
		const huge = "x".repeat(60_000)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify({
				tool: "appliedDiff",
				path: "src/a.ts",
				diff: huge,
				diffStats: { added: 1, removed: 0 },
			}),
		})

		expect(shaped.text).toBeTruthy()
		const parsed = JSON.parse(shaped.text!) as {
			path: string
			diff: string
			diffStats: { added: number }
		}
		expect(parsed.path).toBe("src/a.ts")
		expect(parsed.diffStats.added).toBe(1)
		expect(parsed.diff.length).toBeLessThan(huge.length)
		expect(parsed.diff).toContain("[truncated")
	})

	it("shapes say:tool, command, and use_mcp_server asks", () => {
		const huge = "y".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 100)
		for (const [message, keys] of [
			[
				{
					ts: 1,
					type: "say" as const,
					say: "tool" as const,
					text: JSON.stringify({ content: huge, code: huge }),
				},
				["content", "code"],
			],
			[
				{
					ts: 2,
					type: "ask" as const,
					ask: "command" as const,
					text: JSON.stringify({ result: huge }),
				},
				["result"],
			],
			[
				{
					ts: 3,
					type: "ask" as const,
					ask: "use_mcp_server" as const,
					text: JSON.stringify({ originalContent: huge }),
				},
				["originalContent"],
			],
		] as const) {
			const shaped = projectClineMessageForRemote(message)
			const parsed = JSON.parse(shaped.text!) as Record<string, string>
			expect(Object.keys(parsed)).toEqual(keys)
			for (const key of keys) {
				expect(parsed[key]).toMatch(/^y{1000,}\n…\[truncated \d+ chars\]$/)
				expect(parsed[key]!.length).toBeLessThanOrEqual(REMOTE_MESSAGE_TEXT_MAX_CHARS)
			}
		}
	})

	it("truncates non-JSON tool text and invalid JSON arrays/objects", () => {
		const huge = "z".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 50)
		expect(projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text: huge }).text).toContain(
			"[truncated",
		)
		expect(
			projectClineMessageForRemote({
				ts: 2,
				type: "ask",
				ask: "tool",
				text: JSON.stringify(["not", "an", "object"]),
			}).text,
		).toBe(JSON.stringify(["not", "an", "object"]))
		expect(
			projectClineMessageForRemote({
				ts: 3,
				type: "ask",
				ask: "tool",
				text: `{${"n".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 20)}`,
			}).text,
		).toContain("[truncated")
	})

	it("enforces an aggregate serialized character budget across many large fields", () => {
		const chunk = "z".repeat(20_000)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify({
				a: chunk,
				b: chunk,
				c: chunk,
				d: chunk,
				e: chunk,
				f: chunk,
			}),
		})
		expect(shaped.text!.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
		// Strings halve together until six of them fit: 48,000 -> 24,000 -> 12,000 characters each.
		const marker = `\n…[truncated ${chunk.length - 12_000} chars]`
		const kept = `${"z".repeat(12_000 - marker.length)}${marker}`
		expect(JSON.parse(shaped.text!)).toEqual({ a: kept, b: kept, c: kept, d: kept, e: kept, f: kept })
	})

	it("keeps valid JSON when a wide tool object is still over budget after string shrinking", () => {
		// Numbers cannot be shrunk like strings, so this stays over the budget after string halving.
		const fields = Object.fromEntries(
			Array.from({ length: 2000 }, (_, i) => [`k${i}`, Array.from({ length: 20 }, () => 123456789)]),
		)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify(fields),
		})
		expect(shaped.text!.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
		expect(JSON.parse(shaped.text!)).toEqual(Object.fromEntries(Object.entries(fields).slice(0, 459)))
	})

	it("keeps the shortened values when an object of many strings is still over budget after string halving", () => {
		const names = Array.from({ length: 500 }, (_, index) => `k${index}`)
		const text = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify(Object.fromEntries(names.map((name) => [name, "v".repeat(1_000)]))),
		}).text!
		expect(text.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
		// Halving stops at 375 characters per string, so far more keys fit than at their full 1,000.
		const marker = `\n…[truncated ${1_000 - 375} chars]`
		const kept = `${"v".repeat(375 - marker.length)}${marker}`
		expect(JSON.parse(text)).toEqual(Object.fromEntries(names.slice(0, 248).map((name) => [name, kept])))
	})

	it("keeps the leading items of a top-level array that is still over budget after string halving", () => {
		// Each top-level item holds its own index, so a tail or reordered result would not match.
		const grid = Array.from({ length: 20 }, (_, index) =>
			Array.from({ length: 20 }, () => Array.from({ length: 20 }, () => Array.from({ length: 20 }, () => index))),
		)
		const text = projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text: JSON.stringify(grid) }).text!
		expect(text.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
		expect(JSON.parse(text)).toEqual(grid.slice(0, 5))
	})

	it("keeps only the leading items of a long nested array that is well inside the budget", () => {
		const files = Array.from({ length: REMOTE_MESSAGE_ARRAY_MAX_ITEMS + 5 }, (_, index) => `file-${index}`)
		const text = JSON.stringify({ tool: "readFile", meta: { files } })
		expect(text.length).toBeLessThan(REMOTE_MESSAGE_JSON_MAX_CHARS)

		const shaped = projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text })

		expect(JSON.parse(shaped.text!)).toEqual({
			tool: "readFile",
			meta: { files: files.slice(0, REMOTE_MESSAGE_ARRAY_MAX_ITEMS) },
		})
	})

	it("recursively truncates nested tool JSON strings beyond top-level keys", () => {
		const huge = "n".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 80)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify({
				tool: "updateTodoList",
				path: "src/a.ts",
				meta: {
					summary: huge,
					nested: { note: huge, keep: "ok" },
				},
				todos: [
					{ id: "1", content: huge },
					{ id: "2", content: "short" },
				],
			}),
		})
		const parsed = JSON.parse(shaped.text!) as {
			path: string
			meta: { summary: string; nested: { note: string; keep: string } }
			todos: Array<{ id: string; content: string }>
		}
		expect(parsed.path).toBe("src/a.ts")
		expect(parsed.meta.nested.keep).toBe("ok")
		expect(parsed.meta.summary).toContain("[truncated")
		expect(parsed.meta.nested.note).toContain("[truncated")
		expect(parsed.todos[0]?.content).toContain("[truncated")
		expect(parsed.todos[1]?.content).toBe("short")
		expect(parsed.meta.summary.length).toBeLessThanOrEqual(REMOTE_MESSAGE_TEXT_MAX_CHARS + 40)
	})

	it("shapes batchDiffs entries and leaves non-object batch entries untouched", () => {
		const huge = "d".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 10)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify({
				batchDiffs: [
					{ path: "a.ts", diff: huge, content: huge },
					"skip-me",
					null,
					{ path: "b.ts", note: "ok" },
					...Array.from({ length: 25 }, (_, i) => ({ path: `x${i}.ts`, diff: "small" })),
				],
			}),
		})
		const parsed = JSON.parse(shaped.text!) as {
			batchDiffs: Array<string | null | { path?: string; diff?: string; content?: string }>
		}
		const cut = expect.stringMatching(/^d{1000,}\n…\[truncated \d+ chars\]$/)
		expect(parsed.batchDiffs).toEqual([
			{ path: "a.ts", diff: cut, content: cut },
			"skip-me",
			null,
			{ path: "b.ts", note: "ok" },
			...Array.from({ length: 16 }, (_, i) => ({ path: `x${i}.ts`, diff: "small" })),
		])
	})

	it("truncates plain text and reasoning, and leaves out images too large to send whole", () => {
		const hugeText = "t".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 20)
		const hugeImage = "i".repeat(REMOTE_MESSAGE_IMAGE_MAX_CHARS + 20)
		const image = "data:image/png;base64,AAAA"
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "say",
			say: "text",
			text: hugeText,
			reasoning: hugeText,
			images: [hugeImage, image, image, image],
		})
		expect(shaped.text).toContain("[truncated")
		expect(shaped.reasoning).toContain("[truncated")
		expect(shaped.images).toEqual([image, image].slice(0, REMOTE_MESSAGE_IMAGE_MAX_COUNT))
	})

	it("keeps an image of exactly the largest size and leaves out one a character longer", () => {
		const largest = "i".repeat(REMOTE_MESSAGE_IMAGE_MAX_CHARS)
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "say",
			say: "text",
			images: [`${largest}i`, largest],
		})
		expect(shaped.images).toEqual([largest])
	})

	it("leaves short non-tool messages unchanged", () => {
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "say",
			say: "text",
			text: "hello",
			reasoning: "think",
			images: ["img"],
		})
		expect(shaped).toMatchObject({
			text: "hello",
			reasoning: "think",
			images: ["img"],
		})
	})

	it("limits snapshot windows", () => {
		const messages = Array.from({ length: REMOTE_SNAPSHOT_MAX_MESSAGES + 40 }, (_, i) => ({
			ts: i,
			type: "say" as const,
			say: "text" as const,
			text: `m${i}`,
		}))
		expect(projectClineMessagesForSnapshot(messages)).toEqual(messages.slice(40))
	})

	it("keeps a wide tool object inside the budget quickly, as valid JSON", () => {
		const wide = Object.fromEntries(Array.from({ length: 8_000 }, (_, i) => [`key${i}`, "v".repeat(20)]))
		const started = Date.now()
		const text = projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text: JSON.stringify(wide) }).text!
		expect(Date.now() - started).toBeLessThan(2_000)
		expect(text.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
		const parsed = JSON.parse(text) as Record<string, string>
		expect(Object.keys(parsed)[0]).toBe("key0")
		expect(Object.keys(parsed).length).toBeGreaterThan(1_000)
	})

	it("keeps the leading items of a top-level array whose items are each over the budget", () => {
		// Keys of 30,000 characters make each object over the budget and keep the kept prefix small.
		const key = (n: number, i: number) => `item${n}key${i}`.padEnd(30_000, "k")
		const items = Array.from({ length: 20 }, (_, n) =>
			Object.fromEntries(Array.from({ length: 5 }, (_, i) => [key(n, i), `v${i}`])),
		)
		const text = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify(items),
		}).text!

		expect(JSON.parse(text)).toEqual([{ [key(0, 0)]: "v0", [key(0, 1)]: "v1", [key(0, 2)]: "v2" }])
		expect(text.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
	})

	it("shapes deeply nested oversized arrays quickly", () => {
		const leaf = { blob: "z".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS), keep: "ok" }
		let nested: unknown = [leaf, leaf, leaf]
		for (let depth = 0; depth < 200; depth += 1) nested = [nested]
		const started = Date.now()
		const text = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "tool",
			text: JSON.stringify(nested),
		}).text!
		expect(Date.now() - started).toBeLessThan(1_000)
		// Halving each blob once to 24,000 characters brings the three leaves under the budget.
		const cap = REMOTE_MESSAGE_TEXT_MAX_CHARS / 2
		const marker = `\n…[truncated ${REMOTE_MESSAGE_TEXT_MAX_CHARS - cap} chars]`
		const keptLeaf = { blob: `${"z".repeat(cap - marker.length)}${marker}`, keep: "ok" }
		let expected: unknown = [keptLeaf, keptLeaf, keptLeaf]
		for (let depth = 0; depth < 200; depth += 1) expected = [expected]
		expect(JSON.parse(text)).toEqual(expected)
		expect(text.length).toBeLessThanOrEqual(REMOTE_MESSAGE_JSON_MAX_CHARS)
	})

	it("keeps JSON scalars whole when they fit and sends a placeholder when they do not", () => {
		const shape = (text: string) => projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text }).text
		const fits = JSON.stringify("s".repeat(50_000))
		expect(shape(fits)).toBe(fits)
		expect(shape("12345")).toBe("12345")
		expect(shape(JSON.stringify("s".repeat(REMOTE_MESSAGE_JSON_MAX_CHARS)))).toBe('{"truncated":true}')
		expect(shape("1".repeat(REMOTE_MESSAGE_JSON_MAX_CHARS + 1))).toBe('{"truncated":true}')
	})

	it("returns valid JSON for tool text too deeply nested to shape", () => {
		const deep = "[".repeat(30_000) + "0" + "]".repeat(30_000)
		expect(projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text: deep }).text).toBe(deep)
		const deeper = "[".repeat(60_000) + "0" + "]".repeat(60_000)
		expect(deeper.length).toBeGreaterThan(REMOTE_MESSAGE_JSON_MAX_CHARS)
		expect(projectClineMessageForRemote({ ts: 1, type: "ask", ask: "tool", text: deeper }).text).toBe(
			'{"truncated":true}',
		)
		const shallow = projectClineMessageForRemote({
			ts: 1,
			type: "ask",
			ask: "command",
			text: "x".repeat(60_000),
		}).text!
		expect(shallow.length).toBeLessThanOrEqual(REMOTE_MESSAGE_TEXT_MAX_CHARS)
	})

	it("keeps a snapshot inside the request size budget, newest messages first", () => {
		const big = "b".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS)
		const messages = Array.from({ length: REMOTE_SNAPSHOT_MAX_MESSAGES }, (_, i) => ({
			ts: i,
			type: "say" as const,
			say: "text" as const,
			text: big,
			reasoning: big,
		}))
		const window = projectClineMessagesForSnapshot(messages)
		expect(JSON.stringify(window).length).toBeLessThanOrEqual(REMOTE_SNAPSHOT_MAX_CHARS)
		expect(window.length).toBeLessThan(messages.length)
		expect(window.at(-1)?.ts).toBe(REMOTE_SNAPSHOT_MAX_MESSAGES - 1)
	})

	it("counts the array's brackets and commas against the snapshot budget", () => {
		const image = (fill: string) => `data:image/png;base64,${fill.repeat(299_000)}`
		const sized = (ts: number, length: number) => {
			const message = {
				ts,
				type: "say" as const,
				say: "text" as const,
				text: "",
				images: [image("a"), image("b")],
			}
			message.text = "t".repeat(length - JSON.stringify(message).length)
			expect(JSON.stringify(projectClineMessageForRemote(message)).length).toBe(length)
			return message
		}

		// 4 messages + 3 commas + 2 brackets = exactly the budget.
		const exact = [sized(1, 624_999), sized(2, 624_999), sized(3, 624_999), sized(4, 624_998)]
		expect(JSON.stringify(exact).length).toBe(REMOTE_SNAPSHOT_MAX_CHARS)
		expect(projectClineMessagesForSnapshot(exact)).toEqual(exact)

		const overByOne = [sized(1, 624_999), sized(2, 624_999), sized(3, 624_999), sized(4, 624_999)]
		expect(JSON.stringify(overByOne).length).toBe(REMOTE_SNAPSHOT_MAX_CHARS + 1)
		expect(projectClineMessagesForSnapshot(overByOne)).toEqual(overByOne.slice(1))
	})

	it("leaves out a message too large to send on its own instead of sending an empty snapshot", () => {
		const older = { ts: 1, type: "say" as const, say: "text" as const, text: "older" }
		const newer = { ts: 2, type: "say" as const, say: "text" as const, text: "newer" }
		const oversized = {
			ts: 3,
			type: "say" as const,
			say: "text" as const,
			text: "big",
			checkpoint: { blob: "z".repeat(REMOTE_SNAPSHOT_MAX_CHARS) },
		}
		expect(projectClineMessagesForSnapshot([older, newer, oversized])).toEqual([older, newer])
	})

	it("truncates a context condensation summary", () => {
		const shaped = projectClineMessageForRemote({
			ts: 1,
			type: "say",
			say: "condense_context",
			contextCondense: {
				cost: 0.1,
				prevContextTokens: 100,
				newContextTokens: 10,
				summary: "s".repeat(REMOTE_MESSAGE_TEXT_MAX_CHARS + 10),
			},
		})
		expect(shaped.contextCondense).toEqual({
			cost: 0.1,
			prevContextTokens: 100,
			newContextTokens: 10,
			summary: expect.stringMatching(/^s{1000,}\n…\[truncated 10 chars\]$/),
		})
		expect(shaped.contextCondense!.summary.length).toBe(REMOTE_MESSAGE_TEXT_MAX_CHARS)
	})

	it("keeps a tool field named __proto__ like any other field", () => {
		const project = (fields: string) =>
			projectClineMessageForRemote({
				ts: 1,
				type: "ask",
				ask: "tool",
				text: `{"__proto__":{"flag":true},${fields}}`,
			}).text!
		expect(project('"keep":"ok"')).toBe('{"__proto__":{"flag":true},"keep":"ok"}')

		// Over the budget, the leading fields that fit are kept one by one.
		const wide = Array.from({ length: 20_000 }, (_, index) => `"k${index}":${index}`).join(",")
		expect(project(wide)).toMatch(/^\{"__proto__":\{"flag":true\},"k0":0,/)
	})
})
