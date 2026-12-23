import { z } from "zod"

import { clineMessageSchema } from "@roo-code/types"

/**
 * Public wire types for Zoo account remote task control.
 * Paths live under /api/extension/remote/* and use the extension session token.
 */

export const zooRemoteCommandTypeSchema = z.enum([
	"message",
	"approve_ask",
	"deny_ask",
	"cancel_task",
	"resume_task",
	"start_task",
	"switch_mode",
	"answer_followup",
	"terminal_operation",
	"switch_model",
	"end_remote_session",
])

export type ZooRemoteCommandType = z.infer<typeof zooRemoteCommandTypeSchema>

/** Command ids go into URL paths, so only characters that need no encoding and cannot form a dot segment. */
export const zooRemoteCommandIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)

export const REMOTE_COMMAND_TEXT_MAX_CHARS = 100_000
export const REMOTE_COMMAND_IMAGE_MAX_CHARS = 1_500_000
export const REMOTE_COMMAND_IMAGE_MAX_COUNT = 8

/**
 * Images arrive as base64 data URLs of the types a task accepts, and the data must start with that
 * type's file signature, so an empty or mislabelled image fails before it replaces the current task.
 * They are plain ASCII, and the poll response is standard JSON that does not escape "/", so their
 * length is their size on the wire and a full poll stays under the client's response limit.
 */
export const zooRemoteCommandImageSchema = z
	.string()
	.max(REMOTE_COMMAND_IMAGE_MAX_CHARS)
	.regex(
		/^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/|gif;base64,R0lGOD[dl]h|webp;base64,UklGR[g-v][A-Za-z0-9+/]{4}[BFJNRVZdhlptx159]XRUJQ)[A-Za-z0-9+/]*={0,2}$/,
	)

export const zooRemoteCommandSchema = z.object({
	commandId: zooRemoteCommandIdSchema,
	type: zooRemoteCommandTypeSchema,
	taskId: z.string().max(200).optional(),
	payload: z
		.object({
			text: z.string().max(REMOTE_COMMAND_TEXT_MAX_CHARS).optional(),
			images: z.array(zooRemoteCommandImageSchema).max(REMOTE_COMMAND_IMAGE_MAX_COUNT).optional(),
			mode: z.string().max(64).optional(),
			/** Timestamp of the ask the user approved or denied. */
			askTs: z.number().optional(),
			/** What the user chose while a command is still running. */
			terminalOperation: z.enum(["continue", "abort"]).optional(),
			modelId: z.string().max(200).optional(),
		})
		.optional(),
	timestamp: z.number().optional(),
})

export type ZooRemoteCommand = z.infer<typeof zooRemoteCommandSchema>

/** Commands kept from one poll. Invalid entries are returned separately so they can be acked. */
export type ZooRemoteCommandsResponse = {
	commands: ZooRemoteCommand[]
	invalidCommandIds: string[]
}

export const zooRemoteEventTypeSchema = z.enum([
	"message",
	"task_active",
	"task_interactive",
	"task_idle",
	"task_resumable",
	"task_completed",
	"task_aborted",
	"mode_switched",
])

export type ZooRemoteEventType = z.infer<typeof zooRemoteEventTypeSchema>

export const zooRemoteMessageActionSchema = z.enum(["created", "updated"])

export const zooRemoteEventSchema = z.object({
	type: zooRemoteEventTypeSchema,
	taskId: z.string().min(1),
	message: clineMessageSchema.optional(),
	action: zooRemoteMessageActionSchema.optional(),
	mode: z.string().optional(),
	seq: z.number().int().nonnegative().optional(),
	timestamp: z.number(),
})

export type ZooRemoteEvent = z.infer<typeof zooRemoteEventSchema>

export const zooRemotePresenceSchema = z.object({
	instanceId: z.string().min(1),
	apiProvider: z.string().min(1),
	workspacePath: z.string().optional(),
	taskId: z.string().optional(),
	online: z.boolean(),
	editorName: z.string().optional(),
	extensionVersion: z.string().optional(),
	/** The mode the IDE is in now, and every mode its picker offers. */
	mode: z.string().optional(),
	modes: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string().optional() })).optional(),
	/** The Zoo Gateway model the IDE's current profile uses. */
	modelId: z.string().optional(),
})

export type ZooRemotePresence = z.infer<typeof zooRemotePresenceSchema>

export const zooRemoteCommandAckSchema = z.object({
	commandId: zooRemoteCommandIdSchema,
	status: z.enum(["acked", "failed"]),
	errorCode: z.string().optional(),
	message: z.string().optional(),
})

export type ZooRemoteCommandAck = z.infer<typeof zooRemoteCommandAckSchema>

export const zooRemoteSnapshotSchema = z.object({
	instanceId: z.string().min(1),
	taskId: z.string().min(1),
	messages: z.array(clineMessageSchema).max(500),
	mode: z.string().optional(),
})

export type ZooRemoteSnapshot = z.infer<typeof zooRemoteSnapshotSchema>
