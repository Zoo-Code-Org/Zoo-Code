import { Task } from "../Task"
import { RooCodeEventName, type ClineMessage } from "@roo-code/types"
import { setAbortLatch } from "../../../test-utils/run-state"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import { readTaskMessages, saveTaskMessages } from "../../task-persistence/taskMessages"

// A response event must answer only the ask that is armed when it arrives.
// Arrivals while no ask awaits (an orphan click between asks) are discarded by
// the entry reset. The ask arms in the same tick that writes its row — before
// the row publishes — so an arrival during the row's publication flush or the
// completed partial's save carries the ask's token and resolves it (issue 998
// review, human round 1); a client that answers inside the state post must not
// hang the ask.

type ProviderStub = {
	getState: () => Promise<{
		autoApprovalEnabled: boolean
		alwaysAllowExecute: boolean
		allowedCommands: string[]
		deniedCommands: string[]
	}>
	postMessageToWebview: ReturnType<typeof vi.fn>
	postStateToWebviewThrottled: ReturnType<typeof vi.fn>
	flushPostStateToWebviewThrottled: ReturnType<typeof vi.fn>
}

type AskRow = {
	type: string
	ask?: string
	partial?: boolean
	text?: string
	isAnswered?: boolean
	ts: number
}

type AskTargetingTaskAccess = {
	clineMessages: AskRow[]
	askResponse: string | undefined
	askResponseTarget: number | undefined
	askResponseTargetRowTs: number | undefined
	awaitingAskTarget: number | undefined
	awaitingAskTargetRowTs: number | undefined
	askResponseTargetSeq: number
	lastMessageTs: number | undefined
	addToClineMessages: (message: unknown, beforeEmit?: () => void) => Promise<unknown>
	saveClineMessages: () => Promise<unknown>
	updateClineMessage: () => Promise<unknown>
	cancelAutoApprovalTimeout: () => void
	checkpointSave: () => Promise<unknown>
	emit: (event: string, ...args: unknown[]) => void
	providerRef: { deref: () => ProviderStub | undefined }
	messageQueueService?: { isEmpty: () => boolean; messages: { text: string }[] }
	nextAskTarget: () => number
}

const trackedTasks: Task[] = []
const trackedAsks: Promise<unknown>[] = []

function buildTask(provider: ProviderStub | undefined) {
	const task = Object.create(Task.prototype) as Task
	trackedTasks.push(task)
	setAbortLatch(task, false)
	const access = task as unknown as AskTargetingTaskAccess
	// Object.create skips class-field initializers, so the response-slot fields
	// must be seeded here.
	access.askResponseTargetSeq = 0
	access.awaitingAskTarget = undefined
	access.awaitingAskTargetRowTs = undefined
	access.askResponseTarget = undefined
	access.askResponseTargetRowTs = undefined
	access.clineMessages = []
	access.askResponse = undefined
	access.lastMessageTs = undefined
	access.addToClineMessages = vi.fn(async (_message: unknown, beforeEmit?: () => void) => {
		// The mock stands in for the publication boundary, so it must run the
		// arm hook the real method runs just before its Message event.
		beforeEmit?.()
	})
	access.saveClineMessages = vi.fn(async () => {})
	access.updateClineMessage = vi.fn(async () => {})
	access.cancelAutoApprovalTimeout = vi.fn(() => {})
	access.checkpointSave = vi.fn(async () => {})
	access.emit = vi.fn()
	access.providerRef = { deref: () => provider }

	// Track every ask promise so the afterEach can settle a poll that a
	// failed assertion leaves waiting.
	const realAsk = task.ask.bind(task)
	;(
		task as unknown as {
			ask: (...args: Parameters<Task["ask"]>) => ReturnType<Task["ask"]>
		}
	).ask = (...args) => {
		const promise = realAsk(...args)
		trackedAsks.push(promise.catch(() => undefined))
		return promise
	}

	return task
}

async function attachQueue(task: Task) {
	const { MessageQueueService } = await import("../../message-queue/MessageQueueService")
	;(task as unknown as AskTargetingTaskAccess).messageQueueService = new MessageQueueService()
}

function stubProvider(): ProviderStub {
	return {
		postMessageToWebview: vi.fn().mockResolvedValue(undefined),
		postStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		flushPostStateToWebviewThrottled: vi.fn().mockResolvedValue(undefined),
		getState: async () => ({
			autoApprovalEnabled: false,
			alwaysAllowExecute: false,
			allowedCommands: [],
			deniedCommands: [],
		}),
	}
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe("ask response targeting", () => {
	// A failed assertion leaves the ask's poll running: the wait returns only
	// on abort, a moved ts, or a matching response. Abort every tracked task
	// and settle every ask promise so a pending ask does not outlive its
	// test, even on a failing run (review 6084536709).
	afterEach(async () => {
		for (const task of trackedTasks.splice(0)) {
			setAbortLatch(task, true)
		}
		await Promise.allSettled(trackedAsks.splice(0))
	})

	it("resolves an ask answered by a created Message listener during publication", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// The row's publication boundary: addToClineMessages flushes the row
		// to the webview, arms the ask's token (the beforeEmit hook), then
		// emits the `created` Message event. A REAL listener on that event
		// must be able to answer the armed ask: if the arm moved after the
		// event, the listener's response would carry no token and the ask
		// would stay pending. The fixture mocks emit, so this test transplants
		// the real EventEmitter emit and answers from a registered listener
		// (review 6079358113 follow-up 4714138962 -- a beforeEmit injection
		// cannot observe the arm-versus-event order).
		const realEmit = Task.prototype.emit.bind(task) as (event: string, payload: unknown) => boolean
		access.emit = realEmit
		task.on(RooCodeEventName.Message, ({ action, message }) => {
			if (action === "created" && message.type === "ask") {
				task.handleWebviewAskResponse("yesButtonClicked")
			}
		})

		// The real publication (flush, arm, emit, save) so the created event
		// actually fires with the ask row.
		const realAdd = (
			Task.prototype as unknown as {
				addToClineMessages: (message: unknown, beforeEmit?: () => void) => Promise<unknown>
			}
		).addToClineMessages.bind(task)
		access.addToClineMessages = realAdd

		const askPromise = task.ask("command", "echo hi", false)
		const answered = askPromise.then(
			() => "answered" as const,
			() => "thrown" as const,
		)
		const outcome = await Promise.race([
			answered,
			tick()
				.then(() => tick())
				.then(() => tick())
				.then(() => tick())
				.then(() => "waiting" as const),
		])

		expect(outcome).toBe("answered")

		const result = await askPromise
		expect(result.response).toBe("yesButtonClicked")
	})

	it("does not answer the next ask with an orphan left by the previous one", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)

		const firstAsk = task.ask("command", "echo one", false)
		setTimeout(() => {
			task.approveAsk()
		}, 0)
		await firstAsk

		// The duplicate click event of the same physical action delivers now:
		// the previous ask already consumed its response and nothing awaits.
		task.handleWebviewAskResponse("yesButtonClicked")

		const secondAsk = task.ask("command", "echo two", false)
		let answeredEarly = false
		const answered = secondAsk
			.then(() => {
				answeredEarly = true
				return "answered"
			})
			.catch(() => "thrown")
		const outcome = await Promise.race([
			answered,
			tick().then(() => tick().then(() => tick().then(() => "waiting"))),
		])

		// The entry reset already discards the orphan when the next ask starts,
		// so this holds on the unfixed code too. It pins the contract end to end.
		expect(outcome).toBe("waiting")
		expect(answeredEarly).toBe(false)

		setTimeout(() => {
			task.approveAsk()
		}, 0)
		await secondAsk
	})

	it("keeps a newer ask's armed token when a superseded ask cleans up", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		const firstAsk = task
			.ask("command", "echo one", false)
			.catch((error: unknown) => (String(error).includes("superseded") ? "superseded" : `other:${String(error)}`))

		// Ask 1 is armed once its token is minted and its wait runs.
		await vi.waitFor(() => {
			if (access.awaitingAskTarget === undefined) {
				throw new Error("ask 1 not armed yet")
			}
		})

		// A superseding ask 2 races in: its entry reset bumps lastMessageTs and
		// its arm lands while ask 1 is still winding down, because both sides
		// await. This is the exact interleaving under review; both effects are
		// applied here so the poll scheduling cannot dodge them.
		access.lastMessageTs = Date.now()
		const secondToken = access.nextAskTarget()
		access.awaitingAskTarget = secondToken

		// Ask 1's poll observes the supersession and runs its superseded-ask
		// cleanup. That cleanup must clear only a token that still belongs to
		// ask 1, never the newer ask's arm. The window spans one 100ms poll
		// interval, so a 400ms cap settles it deterministically.
		const outcome = await Promise.race([
			firstAsk,
			new Promise((resolve) => setTimeout(resolve, 400)).then(() => "pending" as const),
		])
		expect(outcome).toBe("superseded")
		expect(access.awaitingAskTarget).toBe(secondToken)
	})

	it("does not stamp the command ask answered when the arrival is an orphan", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		access.clineMessages = [{ type: "ask", ask: "command", ts: 1, isAnswered: undefined, partial: undefined }]
		// Nothing is armed: the arrival tags as an orphan that the pending ask's
		// wait will discard, so the row must keep its Run/Deny controls.
		access.awaitingAskTarget = undefined

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(access.clineMessages[0]!.isAnswered).toBeUndefined()
		expect(access.updateClineMessage).not.toHaveBeenCalled()
		expect(access.saveClineMessages).not.toHaveBeenCalled()
	})

	it("stamps the command ask answered when the arrival carries the armed token", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		access.clineMessages = [{ type: "ask", ask: "command", ts: 1, isAnswered: undefined, partial: undefined }]
		access.awaitingAskTarget = 7
		// The arm records the owning row; the stamp settles that row.
		access.awaitingAskTargetRowTs = 1

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(access.clineMessages[0]!.isAnswered).toBe(true)
	})

	it("stamps only the command row that owns the arrival's target", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// Ask A is armed; a newer command ask B's row already sits unanswered
		// in the history while B is inside its publication. A recency
		// predicate would settle B and hide its Run/Deny with no resolution
		// coming; ownership settles A.
		const olderRow = { type: "ask", ask: "command", ts: 1, isAnswered: undefined, partial: undefined }
		const newerRow = { type: "ask", ask: "command", ts: 2, isAnswered: undefined, partial: undefined }
		access.clineMessages = [olderRow, newerRow]
		access.awaitingAskTarget = 7
		access.awaitingAskTargetRowTs = 1

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(olderRow.isAnswered).toBe(true)
		expect(newerRow.isAnswered).toBeUndefined()
		expect(access.updateClineMessage).toHaveBeenCalledTimes(1)
		expect(access.updateClineMessage).toHaveBeenCalledWith(olderRow)
	})

	it("resolves the completed partial ask from a response that lands during its save", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// The streaming partial row the completion path updates in place.
		access.clineMessages = [{ type: "ask", ask: "command", ts: 11, partial: true, text: "ec" }]
		// Park the completion path inside its save await. The arm precedes the
		// save (issue 998 review, human round 1): a concurrent state post can
		// show the completed row during this window, so a click on it must be
		// armed and resolve the ask instead of being discarded while the
		// webview hides Run/Deny. Only the first save parks (review r9,
		// additional comment on this test): the answered-stamp save that the
		// response itself starts must complete normally instead of leaking an
		// unreleased promise.
		let releaseSave: (() => void) | undefined
		let saveCalls = 0
		access.saveClineMessages = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					saveCalls += 1
					if (saveCalls === 1) {
						releaseSave = resolve
						return
					}
					resolve()
				}),
		)

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => {
			if (!releaseSave) {
				throw new Error("save not parked yet")
			}
		})

		// The response processed inside the save window: the arm is already
		// installed, so the response carries the ask's token, the row is
		// stamped at once, and the ask resolves when the save releases.
		task.handleWebviewAskResponse("yesButtonClicked")
		expect(access.clineMessages[0]!.isAnswered).toBe(true)
		releaseSave!()

		expect(await askPromise).toMatchObject({ response: "yesButtonClicked" })
	})

	it.each([
		{ label: "complete ask in the partial branch", partial: false as const },
		{ label: "plain ask without the partial flag", partial: undefined },
	])("keeps the newer ask's armed token when an older publication completes late ($label)", async ({ partial }) => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// Park the first ask inside its publication: its beforeEmit arm hook
		// has not run yet.
		let releaseFirstPublication: (() => void) | undefined
		let firstPublicationParked = false
		access.addToClineMessages = async (_message: unknown, beforeEmit?: () => void) => {
			if (!firstPublicationParked) {
				firstPublicationParked = true
				await new Promise<void>((resolve) => {
					releaseFirstPublication = resolve
				})
			}
			beforeEmit?.()
		}

		const firstAsk = task.ask("command", "echo one", partial).then(
			() => "answered" as const,
			() => "thrown" as const,
		)
		try {
			await vi.waitFor(() => {
				if (!releaseFirstPublication) {
					throw new Error("first publication not parked yet")
				}
			})

			// A newer ask races in and completes its publication: its token is
			// armed and lastMessageTs has moved to the newer ask.
			const secondAsk = task.ask("command", "echo two", false)
			await vi.waitFor(() => {
				if (access.awaitingAskTarget === undefined) {
					throw new Error("second ask not armed yet")
				}
			})
			const secondToken = access.awaitingAskTarget

			// The older publication resumes. Its arm must be skipped (the ask is
			// superseded), or it would steal the newer arm and the superseded
			// cleanup would wipe it, leaving the newer ask with no armed target.
			releaseFirstPublication!()
			const firstOutcome = await Promise.race([
				firstAsk,
				new Promise((resolve) => setTimeout(resolve, 400)).then(() => "pending" as const),
			])
			expect(firstOutcome).toBe("thrown")
			expect(access.awaitingAskTarget).toBe(secondToken)

			// The newer ask still answers with its own approval.
			setTimeout(() => {
				task.approveAsk()
			}, 0)
			expect(await secondAsk).toMatchObject({ response: "yesButtonClicked" })
		} finally {
			// The afterEach abort latch cannot unblock a publication parked on
			// this deferred: release it here so cleanup can settle the tracked
			// asks even when an earlier assertion fails (review 6087624965).
			releaseFirstPublication?.()
		}
	})

	it("ends the wait when a same-millisecond supersession clears the arm", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		const askPromise = task.ask("command", "echo hi", false)
		const settled = askPromise.then(
			() => "answered" as const,
			() => "thrown" as const,
		)
		await vi.waitFor(() => {
			if (access.awaitingAskTarget === undefined) {
				throw new Error("ask not armed yet")
			}
		})
		const askTs = access.lastMessageTs!

		// A supersede inside the publication millisecond (review r9 4724196995,
		// ExecuteCommandTool's error path): Date.now() returns askTs again, so
		// supersedePendingAsk's timestamp write never moves the value the wait
		// polls. The cleared arm must end the wait, not leave it hanging with
		// no valid response route.
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(askTs)
		try {
			task.supersedePendingAsk()
		} finally {
			nowSpy.mockRestore()
		}

		// The wait polls on pWaitFor's interval, so give the race a bound that
		// outlasts a poll tick: the fixed code exits on the first poll after
		// the supersession; the unfixed code never exits and reads "waiting".
		const raced = await Promise.race([
			settled,
			new Promise((resolve) => setTimeout(() => resolve("waiting"), 2000)),
		])
		expect(raced).toBe("thrown")
	})

	it("emits TaskInteractive when the ask stays pending past the two-second delay", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess & {
			findMessageByTimestamp: ReturnType<typeof vi.fn>
		}
		access.findMessageByTimestamp = vi.fn((ts: number) => ({ ts, type: "ask", ask: "command", text: "echo hi" }))
		const events: string[] = []
		access.emit = vi.fn((event: string) => {
			events.push(event)
		})

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => {
			if (access.awaitingAskTarget === undefined) {
				throw new Error("ask not armed yet")
			}
		})

		// The interactive notification arms 2s after the ask blocks; the ask
		// stays pending across that delay here.
		await new Promise((resolve) => setTimeout(resolve, 2300))

		expect(events).toContain(RooCodeEventName.TaskInteractive)

		setTimeout(() => {
			task.approveAsk()
		}, 0)
		await askPromise
	}, 15000)

	it("keeps the interactive status timers armed when an orphan lands in the entry window", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess & {
			findMessageByTimestamp: ReturnType<typeof vi.fn>
		}
		access.findMessageByTimestamp = vi.fn((ts: number) => ({ ts, type: "ask", ask: "command", text: "echo hi" }))
		const events: string[] = []
		access.emit = vi.fn((event: string) => {
			events.push(event)
		})

		// The orphan must land inside the publication window: after the entry
		// reset wiped the response slot and before the beforeEmit hook arms
		// the ask. A real addToClineMessages wrapper injects the click there,
		// so the arrival tags with no token and stays an orphan (review
		// 6079358113 follow-up 4714139700 -- the ownership clause that keeps
		// the ask blocking must see this orphan, and only this interleaving
		// reaches it; the pre-ask arrivals the entry reset wipes cannot).
		const realAdd = (
			Task.prototype as unknown as {
				addToClineMessages: (message: unknown, beforeEmit?: () => void) => Promise<unknown>
			}
		).addToClineMessages.bind(task)
		access.addToClineMessages = (message: unknown, beforeEmit?: () => void) =>
			realAdd(message, () => {
				task.handleWebviewAskResponse("yesButtonClicked")
				beforeEmit?.()
			})

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => {
			if (access.awaitingAskTarget === undefined) {
				throw new Error("ask not armed yet")
			}
		})

		// The interactive notification arms 2s after the ask blocks; the ask
		// stays pending past that delay here. The orphan must not mark the
		// ask non-blocking: the ownership clause reads the response's tag,
		// and the orphan's tag is not this ask's token, so the status timers
		// still arm and TaskInteractive still fires.
		await new Promise((resolve) => setTimeout(resolve, 2300))

		expect(events).toContain(RooCodeEventName.TaskInteractive)

		setTimeout(() => {
			task.approveAsk()
		}, 0)
		await askPromise
	}, 15000)

	it("answers a client that replies inside the publication flush", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// The real publication: the arm now runs inside the beforeEmit hook at
		// the top of addToClineMessages, before the state post (issue 998
		// review, human round 1). A headless `--print` client that answers
		// from the posted snapshot — inside postStateToWebviewThrottled —
		// must find the arm installed and resolve the ask; arming after the
		// flush left such a reply an orphan and hung the ask.
		const realAdd = (
			Task.prototype as unknown as {
				addToClineMessages: (message: unknown, beforeEmit?: () => void) => Promise<unknown>
			}
		).addToClineMessages.bind(task)
		access.addToClineMessages = realAdd
		provider.postStateToWebviewThrottled.mockImplementation(async () => {
			task.handleWebviewAskResponse("yesButtonClicked")
		})

		const askPromise = task.ask("command", "echo hi", false)
		const outcome = await Promise.race([
			askPromise.then(
				() => "answered" as const,
				() => "thrown" as const,
			),
			tick()
				.then(() => tick())
				.then(() => tick())
				.then(() => tick())
				.then(() => "waiting" as const),
		])

		expect(outcome).toBe("answered")
		expect(await askPromise).toMatchObject({ response: "yesButtonClicked" })
	})

	it("drops a response that names a different row and requeues its text", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		const commandRow = { type: "ask", ask: "command", ts: 1, isAnswered: undefined, partial: undefined }
		access.clineMessages = [commandRow]
		access.awaitingAskTarget = 7
		access.awaitingAskTargetRowTs = 1

		// The webview sends the ts of the row the user answered. A response
		// naming any other row is stale no matter what the arm holds at
		// processing time (issue 998 review, human round 1): it is dropped,
		// and its text re-enters the queue so the input is not lost.
		task.handleWebviewAskResponse("messageResponse", "stale text", undefined, undefined, 999)

		expect(commandRow.isAnswered).toBeUndefined()
		expect(access.askResponse).toBeUndefined()
		expect(access.messageQueueService!.messages.map((m) => m.text)).toEqual(["stale text"])
		expect(access.saveClineMessages).not.toHaveBeenCalled()

		// A response naming the awaited row passes the gate and settles it.
		task.handleWebviewAskResponse("yesButtonClicked", undefined, undefined, undefined, 1)
		expect(commandRow.isAnswered).toBe(true)
	})

	it("settles nothing when the task has aborted", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		const commandRow = { type: "ask", ask: "command", ts: 1, isAnswered: undefined, partial: undefined }
		access.clineMessages = [commandRow]
		access.awaitingAskTarget = 7
		access.awaitingAskTargetRowTs = 1
		setAbortLatch(task, true)

		// The ask promise has thrown on abort; the arm outlives it, so an
		// ungated late Run would save an answered stamp no ask consumes
		// (issue 998 review, human round 1). The handler must settle nothing.
		task.handleWebviewAskResponse("yesButtonClicked")

		expect(commandRow.isAnswered).toBeUndefined()
		expect(access.askResponse).toBeUndefined()
		expect(access.askResponseTarget).toBeUndefined()
		expect(access.checkpointSave).not.toHaveBeenCalled()
		expect(access.saveClineMessages).not.toHaveBeenCalled()
	})

	it("does not stamp followup or tool rows when the arrival is an orphan", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// A yesButtonClicked with no live arm tags as an orphan the wait will
		// discard. The older stamps had no token check, so such a response
		// marked a new followup or tool row answered and hid its controls
		// (issue 998 review, human round 1).
		const followUpRow = { type: "ask", ask: "followup", ts: 1, isAnswered: undefined }
		const toolRow = { type: "ask", ask: "tool", ts: 2, isAnswered: undefined }
		access.clineMessages = [followUpRow, toolRow]
		access.awaitingAskTarget = undefined
		access.awaitingAskTargetRowTs = undefined

		task.handleWebviewAskResponse("yesButtonClicked")

		expect(followUpRow.isAnswered).toBeUndefined()
		expect(toolRow.isAnswered).toBeUndefined()
		expect(access.saveClineMessages).not.toHaveBeenCalled()
	})

	it("requeues a text reply that lands in the entry window before the arm", async () => {
		const provider = stubProvider()
		const task = buildTask(provider)
		await attachQueue(task)
		const access = task as unknown as AskTargetingTaskAccess

		// The reply must land between the entry reset and the arm: a real
		// addToClineMessages wrapper injects it before the beforeEmit hook.
		// The wait predicate discards the orphan; the fix requeues its text
		// so the user's input reaches the next turn instead of being lost
		// (issue 998 review, human round 1).
		const realAdd = (
			Task.prototype as unknown as {
				addToClineMessages: (message: unknown, beforeEmit?: () => void) => Promise<unknown>
			}
		).addToClineMessages.bind(task)
		access.addToClineMessages = (message: unknown, beforeEmit?: () => void) =>
			realAdd(message, () => {
				task.handleWebviewAskResponse("messageResponse", "orphan text")
				beforeEmit?.()
			})

		const askPromise = task.ask("command", "echo hi", false)
		await vi.waitFor(() => {
			if (access.awaitingAskTarget === undefined) {
				throw new Error("ask not armed yet")
			}
		})

		// The wait's first polls run the discard; the text must be back in
		// the queue while the ask keeps waiting for its own response.
		await tick()
		expect(access.messageQueueService!.messages.map((m) => m.text)).toEqual(["orphan text"])

		setTimeout(() => {
			task.approveAsk()
		}, 0)
		await askPromise
	})

	it("keeps the answered stamp through a real save, merge and reload", async () => {
		// The handler stamps the row and persists it through saveClineMessages,
		// whose save path merges with the on-disk snapshot. The stubbed saves in
		// the tests above prove the stamp is issued; this test proves it
		// survives the real write, a later merged save, and a reload from disk
		// (issue 998 review, human round 1 thread on the real save path).
		const globalStoragePath = await fs.mkdtemp(path.join(os.tmpdir(), "ask-targeting-"))
		try {
			const taskId = "stamp-survives-save"
			const stampedRow: ClineMessage = {
				type: "ask",
				ask: "command",
				ts: 11,
				text: "echo hi",
				partial: false,
				isAnswered: true,
			}
			await saveTaskMessages({ messages: [stampedRow], taskId, globalStoragePath, merge: true })

			// A later save persists a new row and merges with the snapshot on
			// disk, as the concurrent answered-stamp saves do.
			const laterRow: ClineMessage = {
				type: "say",
				say: "text",
				ts: 12,
				text: "run output",
				partial: false,
			}
			await saveTaskMessages({ messages: [laterRow], taskId, globalStoragePath, merge: true })

			const reloaded = await readTaskMessages({ taskId, globalStoragePath })
			expect(reloaded.find((m) => m.ts === 11)?.isAnswered).toBe(true)
			expect(reloaded.find((m) => m.ts === 12)?.text).toBe("run output")
		} finally {
			await fs.rm(globalStoragePath, { recursive: true, force: true })
		}
	})
})
