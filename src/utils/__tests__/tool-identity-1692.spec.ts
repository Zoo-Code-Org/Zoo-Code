import { sanitizeToolUseId, sanitizeOpenAiCallId } from "../tool-id"

// LIFE-GAP-038 / LIFE-BLK-P4-038 (issue 1692 hardened mapping):
// canonical identity must be one-to-one across parse, durable history,
// approval, execution, result, pending action, and restart replay.
// A settlement for one raw call must never clear another call's action.
describe("canonical tool identity bijection (1692)", () => {
	const adversarial = ["call:a", "call/a", "call_a", "call:a:b", "a:b:c", "a.b", "a/b:c", "a b", "a@b"]

	it("keeps distinct raw ids apart after sanitizing", () => {
		const canonical = adversarial.map((id) => sanitizeToolUseId(id))
		expect(new Set(canonical).size).toBe(adversarial.length)
	})

	it("keeps the witness pair apart", () => {
		expect(sanitizeToolUseId("call:a")).not.toBe(sanitizeToolUseId("call/a"))
		expect(sanitizeToolUseId("call:a")).not.toBe(sanitizeToolUseId("call_a"))
		expect(sanitizeToolUseId("call/a")).not.toBe(sanitizeToolUseId("call_a"))
	})

	it("is a pure function of the raw id, so call and result stay paired", () => {
		for (const id of adversarial) {
			expect(sanitizeToolUseId(id)).toBe(sanitizeToolUseId(id))
		}
	})

	it("produces only characters the strict APIs accept", () => {
		for (const id of adversarial) {
			expect(sanitizeToolUseId(id)).toMatch(/^[A-Za-z0-9_-]+$/)
		}
	})

	it("keeps letter, digit, and hyphen ids unchanged", () => {
		// "_" is the escape marker, so an id that carries "_" changes.
		// That change is the price of one-to-one identity. Ids without
		// "_" or a bad byte pass through, so stored histories with such
		// ids keep their ids.
		expect(sanitizeToolUseId("toolu01AbC-xyz789")).toBe("toolu01AbC-xyz789")
		expect(sanitizeToolUseId("")).toBe("")
	})

	it("keeps distinct raw ids apart through the OpenAI call id path", () => {
		const canonical = adversarial.map((id) => sanitizeOpenAiCallId(id))
		expect(new Set(canonical).size).toBe(adversarial.length)
		for (const id of canonical) {
			expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
			expect(id.length).toBeLessThanOrEqual(64)
		}
	})

	it("keeps long ids with a shared prefix apart after truncation", () => {
		const prefix = "x".repeat(70)
		const a = sanitizeOpenAiCallId(`${prefix}:alpha`)
		const b = sanitizeOpenAiCallId(`${prefix}/alpha`)
		expect(a).not.toBe(b)
		expect(a.length).toBeLessThanOrEqual(64)
		expect(b.length).toBeLessThanOrEqual(64)
	})
})
