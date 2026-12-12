import { z } from "zod"

import type { Keys, Equals, AssertEqual } from "./type-fu.js"

/**
 * ExperimentId
 */

export const experimentIds = [
	"preventFocusDisruption",
	"imageGeneration",
	"runSlashCommand",
	"customTools",
	"parallelToolExecution",
	"dynamicThinkingEffort",
	"subagents",
] as const

export const experimentIdsSchema = z.enum(experimentIds)

export type ExperimentId = z.infer<typeof experimentIdsSchema>

/**
 * Experiments
 */

export const experimentsSchema = z.object({
	preventFocusDisruption: z.boolean().optional(),
	imageGeneration: z.boolean().optional(),
	runSlashCommand: z.boolean().optional(),
	customTools: z.boolean().optional(),
	parallelToolExecution: z.boolean().optional(),
	dynamicThinkingEffort: z.boolean().optional(),
	subagents: z.boolean().optional(),
})

export type Experiments = z.infer<typeof experimentsSchema>

type _AssertExperiments = AssertEqual<Equals<ExperimentId, Keys<Experiments>>>

export const DEFAULT_SUBAGENT_CONCURRENCY = 2
export const MAX_SUBAGENT_CONCURRENCY = 8
export const subagentConcurrencySchema = z.number().int().min(1).max(MAX_SUBAGENT_CONCURRENCY)

export const SUBAGENT_REQUEST_LIMIT = 12

export const finishedSubagentSchema = z.object({
	id: z.string().uuid(),
	parent: z.string(),
	title: z.string().max(120),
	state: z.enum(["cancelled", "failed", "succeeded"]),
	activity: z.string().max(512),
	output: z.string().max(12000),
	tokens: z.number(),
	started: z.number().optional(),
	ended: z.number(),
	request: z.number().optional(),
	phase: z.enum(["request", "reading", "retry", "summary"]).optional(),
	stopReason: z.enum(["user", "timeout", "disabled"]).optional(),
	error: z.string().max(500).optional(),
})

export type FinishedSubagent = z.infer<typeof finishedSubagentSchema>
export interface SubagentSnapshot extends Omit<FinishedSubagent, "state" | "ended"> {
	state: "queued" | "running" | "stopping" | FinishedSubagent["state"]
	ended?: number
}
