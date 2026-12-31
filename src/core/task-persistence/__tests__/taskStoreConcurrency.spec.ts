import type { HistoryItem } from "@roo-code/types"

import { computeHistoryDelta, DeltaRejectedError, mergeHistoryDelta } from "../taskStoreConcurrency"

function item(status: HistoryItem["status"]): HistoryItem {
	return {
		id: "task",
		number: 1,
		ts: 1,
		task: "task",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		status,
	}
}

describe("mergeHistoryDelta", () => {
	it("rejects an explicit undefined status that would revive a completed task", () => {
		const disk = item("completed")
		const incoming = { ...disk, status: undefined, mode: "must-not-commit" }

		expect(() =>
			mergeHistoryDelta(disk, incoming, { id: disk.id, status: undefined, mode: "must-not-commit" }),
		).toThrow(DeltaRejectedError)
		expect(disk.status).toBe("completed")
		expect("mode" in disk).toBe(false)
	})

	it("normalizes a legacy undefined disk status to explicit active", () => {
		const disk = item(undefined)
		const incoming = { ...disk, status: undefined }

		expect(mergeHistoryDelta(disk, incoming, { id: disk.id, status: undefined }).status).toBe("active")
	})
})

describe("MCP attachment delta normalization", () => {
	it.each([null, 42, {}, "abc", [42], ["invalid"], ["mcp--catalog--old", 42]])(
		"normalizes malformed on-disk attachments %j before unioning",
		(value) => {
			const disk = { ...item("active"), attachedMcpToolNames: value }
			const incoming = { ...item("active"), attachedMcpToolNames: ["mcp--catalog--new"] }
			expect(mergeHistoryDelta(disk, incoming, incoming).attachedMcpToolNames).toEqual(
				Array.isArray(value) && value.includes("mcp--catalog--old")
					? ["mcp--catalog--old", "mcp--catalog--new"]
					: ["mcp--catalog--new"],
			)
		},
	)
})

it.each(["b", undefined])("keeps the task profile name and ID together on switch (%s)", (apiConfigId) => {
	const cached = { ...item("active"), apiConfigName: "A", apiConfigId: "a" }
	const incoming = { ...cached, apiConfigName: "B", apiConfigId }
	const merged = mergeHistoryDelta(cached, incoming, computeHistoryDelta(cached, incoming))
	expect(merged.apiConfigName).toBe("B")
	expect(merged.apiConfigId).toBe(apiConfigId)
})

it("carries the ID through a name-only delta when the local ID matches", () => {
	const cached = { ...item("active"), apiConfigName: "Old B", apiConfigId: "b" }
	const disk = { ...cached, apiConfigName: "C", apiConfigId: "c" }
	const incoming = { ...cached, apiConfigName: "B" }
	const merged = mergeHistoryDelta(disk, incoming, computeHistoryDelta(cached, incoming))
	expect(merged).toMatchObject({ apiConfigName: "B", apiConfigId: "b" })
})
