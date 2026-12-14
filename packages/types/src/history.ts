import { z } from "zod"

import { isCanonicalMcpToolName } from "./mcp.js"

import { todoItemSchema } from "./todo.js"

/**
 * HistoryItem
 */

export const pendingTaskActionSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("create_subtask"),
		actionId: z.string(),
		approvalText: z.string(),
		mode: z.string(),
		message: z.string(),
		todos: z.array(todoItemSchema),
	}),
	z.object({
		kind: z.literal("finish_subtask"),
		actionId: z.string(),
		approvalText: z.string(),
		parentTaskId: z.string(),
		result: z.string(),
	}),
])

export type PendingTaskAction = z.infer<typeof pendingTaskActionSchema>

/**
 * Persisted task status vocabulary.
 *
 * This schema is the one owner for the status values. Every consumer derives
 * its type from it. Do not copy the literal union into another module.
 * LIFE-GAP-013 and #612 record the drift that copied unions caused.
 */
export const historyItemStatusSchema = z.enum(["active", "completed", "delegated", "interrupted"])

/** Persisted task status, derived from the shared schema. */
export type HistoryItemStatus = z.infer<typeof historyItemStatusSchema>

// Older or hand-edited history can contain an invalid attachment field. Do not
// discard the task record or mark a non-array value as an initialized selection.
export const attachedMcpToolNamesSchema = z.preprocess((value) => {
	if (!Array.isArray(value)) return undefined
	const names = value.filter((name): name is string => typeof name === "string" && isCanonicalMcpToolName(name))
	return value.length > 0 && names.length === 0 ? undefined : names
}, z.array(z.string()).optional())

export const historyItemSchema = z
	.object({
		id: z.string(),
		rootTaskId: z.string().optional(),
		parentTaskId: z.string().optional(),
		number: z.number(),
		ts: z.number(),
		task: z.string(),
		title: z.string().optional(), // User-assigned display name; `task` keeps the original prompt
		autoTitle: z.string().optional(), // Generated display name; `title` (manual) takes precedence
		tokensIn: z.number(),
		tokensOut: z.number(),
		cacheWrites: z.number().optional(),
		cacheReads: z.number().optional(),
		totalCost: z.number(),
		size: z.number().optional(),
		workspace: z.string().optional(),
		mode: z.string().optional(),
		apiConfigName: z.string().optional(), // Provider profile name for sticky profile feature
		status: historyItemStatusSchema.optional(),
		delegatedToId: z.string().optional(), // Last child this parent delegated to
		childIds: z.array(z.string()).optional(), // All children spawned by this task
		awaitingChildId: z.string().optional(), // Child currently awaited (set when delegated)
		completedByChildId: z.string().optional(), // Child that completed and resumed this parent
		completionResultSummary: z.string().optional(), // Summary from completed child
		pendingAction: pendingTaskActionSchema.optional(),
		// Absent means routing has not run; an empty array is an initialized selection.
		attachedMcpToolNames: attachedMcpToolNamesSchema,
		// A newer generation replaces names. Older snapshots cannot restore them.
		mcpToolSelectionEpoch: z.number().int().nonnegative().optional().catch(undefined),
		// Index of the last ranked user message in this selection generation.
		mcpToolSelectionMessageIndex: z.number().int().min(-1).optional().catch(undefined),
		// A newer cursor generation replaces the message index. It does not change names.
		mcpToolSelectionCursorEpoch: z.number().int().nonnegative().optional().catch(undefined),
	})
	// Keep unknown fields. A newer record must survive this schema on write-back.
	.passthrough()

export type HistoryItem = z.infer<typeof historyItemSchema>
