import { describe, expect, it } from "vitest"

import type { Anthropic } from "@anthropic-ai/sdk"

import { classifyModelTier, isModelRoutingEnabled, resolveRoutedModelConfig } from "../model-routing"

const userSay = (text: string): Anthropic.Messages.MessageParam => ({ role: "user", content: text })

describe("classifyModelTier", () => {
	it("routes routine asks to the cheap tier", () => {
		expect(classifyModelTier({ messages: [userSay("Fix the typo in the README")] })).toBe("cheap")
	})

	it("routes complex asks to the strong tier based on the latest ask only", () => {
		const messages: Anthropic.Messages.MessageParam[] = [
			userSay("Please refactor the persistence migration"),
			{ role: "assistant", content: [{ type: "text", text: "done" }] },
			userSay("Now fix the typo in the README"),
		]
		expect(classifyModelTier({ messages })).toBe("cheap")
		expect(classifyModelTier({ messages: [userSay("fix the typo first, then refactor")] })).toBe("strong")
	})

	it("escalates to strong after a tool failure or retry", () => {
		expect(classifyModelTier({ messages: [userSay("hi")], didToolFailInCurrentTurn: true })).toBe("strong")
		expect(classifyModelTier({ messages: [userSay("hi")], retryAttempt: 1 })).toBe("strong")
	})

	it("escalates strong modes even for plain asks", () => {
		expect(classifyModelTier({ messages: [userSay("hi")], mode: "debug" })).toBe("strong")
		expect(classifyModelTier({ messages: [userSay("hi")], mode: "code" })).toBe("cheap")
	})
})

describe("resolveRoutedModelConfig", () => {
	const base = {
		apiProvider: "command-code" as const,
		commandCodeModelId: "strong-model",
	}

	it("is disabled without an explicit cheap tier", () => {
		expect(isModelRoutingEnabled({ ...base })).toBe(false)
		expect(resolveRoutedModelConfig({ ...base }, "cheap")).toBeUndefined()
	})

	it("writes the cheap model only on the cheap tier", () => {
		const settings = { ...base, modelRoutingCheapModelId: "cheap-model" }
		expect(isModelRoutingEnabled(settings)).toBe(true)
		expect(resolveRoutedModelConfig(settings, "cheap")?.commandCodeModelId).toBe("cheap-model")
		// Strong tier without override falls back to the configured model:
		// no rebuild needed, the explicit UI choice is preserved.
		expect(resolveRoutedModelConfig(settings, "strong")).toBeUndefined()
	})

	it("uses the explicit strong override when configured", () => {
		const settings = {
			...base,
			commandCodeModelId: "cheap-model",
			modelRoutingCheapModelId: "cheap-model",
			modelRoutingStrongModelId: "strong-model",
		}
		expect(resolveRoutedModelConfig(settings, "strong")?.commandCodeModelId).toBe("strong-model")
		expect(resolveRoutedModelConfig(settings, "cheap")).toBeUndefined()
	})
})
