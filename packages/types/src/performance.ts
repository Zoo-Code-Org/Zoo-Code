import { z } from "zod"

const amount = z.number().finite().nonnegative()
const count = amount.int().safe()
const measurement = z.discriminatedUnion("available", [
	z.object({ available: z.literal(true), value: amount }).strict(),
	z.object({ available: z.literal(false), reason: z.string().min(1).max(128) }).strict(),
])

export const inputAccountingSchema = z
	.object({
		version: z.literal(1),
		semantics: z.enum(["inclusive", "exclusive", "unknown"]),
		input: count,
		reads: count,
		writes: count,
	})
	.strict()

export type InputAccounting = z.infer<typeof inputAccountingSchema>
export const hostPerformanceSchema = z
	.object({
		version: z.literal(1),
		taskId: z.string().min(1),
		scope: z.literal("extension-host-process"),
		pid: count.positive(),
		sampleIntervalMs: count.positive(),
		samples: count.positive(),
		cpuUserMs: amount,
		cpuSystemMs: amount,
		peakRssBytes: count,
		durationMs: amount,
		terminal: z.enum(["completionMessage", "taskCompleted", "aborted"]),
	})
	.strict()
export type HostPerformance = z.infer<typeof hostPerformanceSchema>

export const performanceMetricsSchema = z
	.object({
		version: z.literal(1),
		identity: z.string().min(1).max(128),
		taskMs: measurement,
		phases: z.object({
			setupMs: measurement,
			taskStartMs: measurement,
			usageDrainMs: measurement,
			teardownMs: measurement,
			gradingMs: measurement,
		}),
		logicalRequests: measurement,
		totalInput: measurement,
		uncachedInput: measurement,
		cacheReads: measurement,
		cacheWrites: measurement,
		condensationAttempts: measurement.optional(),
		condensationManual: measurement.optional(),
		condensationAutomatic: measurement.optional(),
		condensations: measurement,
		condensationFailures: measurement,
		hostCpuMs: measurement,
		hostPeakRssBytes: measurement,
		renderMs: measurement,
		updateLatencyMs: measurement,
		rendererHeapBytes: measurement,
		host: hostPerformanceSchema.optional(),
	})
	.strict()
export type PerformanceMetrics = z.infer<typeof performanceMetricsSchema>

const replayStage = z.object({
	updateLatencyMs: amount,
	heapUsedBytes: count,
	rendererPeakHeap: z.object({ peakBytes: count.nullable(), samples: count, intervalMs: count.positive() }),
	layoutMs: amount.nullable(),
	styleMs: amount.nullable(),
	scriptMs: amount.nullable(),
	react: z.object({ commits: count, durationMs: amount }).nullable(),
})
const replayHost = z.object({
	scope: z.literal("extension-host-process"),
	pid: count.positive(),
	cpuUserMs: amount,
	cpuSystemMs: amount,
	peakRssBytes: count,
	samples: count.positive(),
	sampleIntervalMs: count.positive(),
})
export const performanceReplaySchema = z.object({
	mode: z.literal("performance-replay-v1"),
	variant: z.enum(["base", "candidate"]),
	workload: z.enum(["repeated", "unique"]),
	generation: z.string().min(1),
	buildIdentity: z.string().min(1),
	samplingEnabled: z.boolean(),
	repeat: count,
	vscode: z.string().min(1),
	hardware: z.object({
		cpus: z.string().min(1),
		cores: count.positive(),
		memoryBytes: count.positive(),
		platform: z.string().min(1),
		arch: z.string().min(1),
	}),
	stages: z.object({
		empty: replayStage,
		condensed: replayStage,
		streamed: replayStage,
		condensedHost: replayHost,
		streamedHost: replayHost,
		loaded: replayStage,
		switched: replayStage,
		emptyHost: replayHost,
		loadedHost: replayHost,
		switchedHost: replayHost,
	}),
})
export type PerformanceReplay = z.infer<typeof performanceReplaySchema>

export const performancePlanSchema = z
	.object({
		version: z.literal(1),
		generation: z.string().min(1),
		repetitions: count.min(2).max(100),
		purpose: z.enum(["regression", "overhead"]),
		workloads: z
			.array(z.enum(["repeated", "unique"]))
			.min(1)
			.max(2),
	})
	.strict()
export type PerformancePlan = z.infer<typeof performancePlanSchema>
