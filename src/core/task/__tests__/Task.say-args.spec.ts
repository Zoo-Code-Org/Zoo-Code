// Property test for docs/architecture/tla/TaskSayArgs.tla (issue #2057).
import { isDeepStrictEqual } from "node:util"
// The object form of Task.say() must bind each named field to the same payload key
// as the positional signature, on every path, and keep the lastMessageTs rule.
import type { ClineMessage, ContextCondense, ContextTruncation, ToolProgressStatus } from "@roo-code/types"

import { Task } from "../Task"
import { initialRunState } from "../run-state/runState"

type SaySink = {
	addToClineMessages: (message: ClineMessage) => Promise<void>
}

type SayCall = {
	type: "text"
	text?: string
	images?: string[]
	partial?: boolean
	checkpoint?: Record<string, unknown>
	progressStatus?: ToolProgressStatus
	isNonInteractive?: boolean
	contextCondense?: ContextCondense
	contextTruncation?: ContextTruncation
}

function createSayTask() {
	const captured: ClineMessage[] = []
	const task = Object.create(Task.prototype) as Task
	Object.assign(task, {
		runState: initialRunState,
		taskId: "task-1",
		instanceId: "instance-1",
		clineMessages: [],
		lastMessageTs: 0,
		providerRef: { deref: () => undefined },
		saveClineMessages: vi.fn().mockResolvedValue(true),
		updateClineMessage: vi.fn().mockResolvedValue(undefined),
		cancelPendingPartialMessageUpdate: vi.fn(),
		postPartialMessageUpdate: vi.fn(),
	})
	// The double provides only the say() sink and its helpers.
	;(task as unknown as SaySink).addToClineMessages = async (message) => {
		captured.push(message)
	}
	return { task, captured }
}

const imageValue = ["image-value"]
const checkpointValue = { from: "from-value", to: "to-value", suppressMessage: false }
const progressValue: ToolProgressStatus = { icon: "icon-value", text: "status-value" }
const condenseValue: ContextCondense = {
	cost: 1,
	prevContextTokens: 2,
	newContextTokens: 3,
	summary: "summary-value",
	condenseId: "condense-value",
}
const truncationValue: ContextTruncation = {
	truncationId: "truncation-value",
	messagesRemoved: 4,
	prevContextTokens: 5,
	newContextTokens: 6,
}

const optionalFields = ["text", "images", "checkpoint", "contextCondense", "contextTruncation"] as const

function subsets<T>(items: readonly T[]): T[][] {
	return items.reduce<T[][]>((acc, item) => [...acc, ...acc.map((set) => [...set, item])], [[]])
}

function makeCall(
	fields: readonly (typeof optionalFields)[number][],
	partial: boolean | undefined,
	nonInteractive: boolean | undefined,
): SayCall {
	const call: SayCall = { type: "text" }
	for (const field of fields) {
		Object.assign(call, {
			[field]:
				field === "text"
					? "text-value"
					: field === "images"
						? imageValue
						: field === "checkpoint"
							? checkpointValue
							: field === "contextCondense"
								? condenseValue
								: truncationValue,
		})
	}
	if (partial !== undefined) call.partial = partial
	if (nonInteractive !== undefined) call.isNonInteractive = nonInteractive
	return call
}

describe("Task.say options object", () => {
	it("keeps the payload and lastMessageTs identical for every call shape", async () => {
		const failures: string[] = []
		const partialValues: (boolean | undefined)[] = [undefined, true, false]
		const nonInteractiveValues: (boolean | undefined)[] = [undefined, true, false]

		for (const fields of subsets(optionalFields)) {
			for (const partial of partialValues) {
				for (const nonInteractive of nonInteractiveValues) {
					const { task, captured } = createSayTask()
					const call = makeCall(fields, partial, nonInteractive)
					await task.say(call)
					const sent = captured[0]
					const label = `${JSON.stringify(call)}`

					if (!sent) {
						failures.push(`${label}: no message sent`)
						continue
					}
					if (sent.ts === 0 || task.lastMessageTs !== (nonInteractive === true ? 0 : sent.ts)) {
						failures.push(`${label}: lastMessageTs=${task.lastMessageTs} ts=${sent.ts}`)
					}
					const expectedText = fields.includes("text") ? "text-value" : undefined
					const expectedImages = fields.includes("images") ? imageValue : undefined
					const expectedCondense = fields.includes("contextCondense") ? condenseValue : undefined
					const expectedTruncation = fields.includes("contextTruncation") ? truncationValue : undefined
					const base = {
						type: "say" as const,
						say: call.type,
						text: expectedText,
						images: expectedImages,
						contextCondense: expectedCondense,
						contextTruncation: expectedTruncation,
					}
					const expected = {
						...base,
						ts: undefined,
						...(partial === undefined
							? { checkpoint: fields.includes("checkpoint") ? checkpointValue : undefined }
							: partial
								? { partial: true }
								: {}),
					}
					if (!isDeepStrictEqual({ ...sent, ts: undefined }, expected)) {
						failures.push(`${label}: sent ${JSON.stringify(sent)} expected ${JSON.stringify(expected)}`)
					}
				}
			}
		}

		expect(failures).toStrictEqual([])
	})

	it("applies progressStatus and text to the open partial message", async () => {
		const { task } = createSayTask()
		task.clineMessages = [{ ts: 5, type: "say", say: "text", text: "old", partial: true }]

		await task.say({
			type: "text",
			text: "new",
			images: imageValue,
			partial: true,
			progressStatus: progressValue,
		})

		expect(task.clineMessages[0]).toMatchObject({
			text: "new",
			images: imageValue,
			partial: true,
			progressStatus: progressValue,
		})
	})
})
