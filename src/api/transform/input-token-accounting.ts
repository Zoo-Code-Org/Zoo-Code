import { inputAccountingSchema, type InputAccounting } from "@roo-code/types"

// Preserve reported zero. Unknown cache fields cannot establish a cache miss.
export function inputTokenAccounting(
	semantics: InputAccounting["semantics"],
	input: unknown,
	reads: unknown,
	writes: unknown,
): InputAccounting | undefined {
	const result = inputAccountingSchema.safeParse({ version: 1, semantics, input, reads, writes })
	if (!result.success) return undefined
	const value = result.data
	if (value.semantics === "unknown") return value
	const total = semantics === "inclusive" ? value.input : value.input + value.reads + value.writes
	return Number.isSafeInteger(total) && value.reads + value.writes <= total ? value : undefined
}
