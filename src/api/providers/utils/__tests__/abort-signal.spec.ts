import {
	bridgeExternalAbortSignal,
	createAbortError,
	detachOnAbort,
	isRequestAborted,
	mergeAbortSignalAndTimeout,
	hasUsableTimeout,
	mergeAbortSignals,
	rejectOnAbort,
	resolveModelWithAbort,
	settleOnAbort,
	throwIfAborted,
	MAX_TIMEOUT_MS,
	toSdkTimeoutMs,
	isTimeoutAbort,
} from "../abort-signal"
import { createTimeoutError } from "../request-timeout"
import { withSettleGuard } from "../../../../test-utils/settle-guard"
import { flushMacrotasks } from "../../../../test-utils/timers"

describe("rejectOnAbort", () => {
	it("resolves with the pending value when it settles before the signal aborts", async () => {
		const controller = new AbortController()

		await expect(
			withSettleGuard(rejectOnAbort(Promise.resolve("done"), controller.signal, "TestProvider")),
		).resolves.toBe("done")
		expect(controller.signal.aborted).toBe(false)
	})

	it("rejects with the provider abort error when the signal aborts first", async () => {
		const controller = new AbortController()
		// Never settles: the race must end purely via the abort.
		const pending = new Promise<never>(() => {})
		const race = rejectOnAbort(pending, controller.signal, "TestProvider")
		controller.abort()

		await expect(withSettleGuard(race)).rejects.toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
	})

	it("rejects immediately when the signal is already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		const pending = new Promise<never>(() => {})

		await expect(withSettleGuard(rejectOnAbort(pending, controller.signal, "TestProvider"))).rejects.toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
	})

	it("does not leave a rejecting pending unhandled when the signal is already aborted", async () => {
		// The pre-aborted branch returns before consuming `pending`, so it must still
		// attach a rejection handler; otherwise a rejecting lookup is reported as an
		// unhandled rejection even though the caller already cancelled.
		const controller = new AbortController()
		controller.abort()
		const lookupError = new Error("lookup failed")
		const pending = Promise.reject(lookupError)

		const unhandled: unknown[] = []
		const onUnhandledRejection = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandledRejection)
		try {
			await expect(
				withSettleGuard(rejectOnAbort(pending, controller.signal, "TestProvider")),
			).rejects.toMatchObject({
				name: "AbortError",
				message: "The TestProvider request was aborted",
			})

			// Node reports an unhandled rejection only after the microtask queue drains.
			await flushMacrotasks()
			expect(unhandled).toHaveLength(0)
		} finally {
			// Remove the process-level listener on every exit path: a failed assertion
			// must not leak it into the remaining tests in this file.
			process.off("unhandledRejection", onUnhandledRejection)
		}
	})

	it("propagates the pending rejection when the signal stays active", async () => {
		const controller = new AbortController()
		const boom = new Error("lookup failed")

		await expect(
			withSettleGuard(rejectOnAbort(Promise.reject(boom), controller.signal, "TestProvider")),
		).rejects.toBe(boom)
	})

	it("detaches the abort listener once the pending settles", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

		await expect(
			withSettleGuard(rejectOnAbort(Promise.resolve("done"), controller.signal, "TestProvider")),
		).resolves.toBe("done")

		// The settle path must remove the exact listener that was registered, not just any
		// function: removing a different reference would leave the original abort listener
		// attached to the signal. First require the registration to have happened at all,
		// so a missing registration cannot silently degrade to an undefined comparison.
		expect(addSpy).toHaveBeenCalledTimes(1)
		const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
		expect(typeof registeredListener).toBe("function")
		expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
		addSpy.mockRestore()
		removeSpy.mockRestore()
	})

	it("detaches the abort listener when the pending rejects", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
		const lookupError = new Error("lookup failed")

		await expect(
			withSettleGuard(rejectOnAbort(Promise.reject(lookupError), controller.signal, "TestProvider")),
		).rejects.toBe(lookupError)

		// The settle path must remove the exact listener that was registered, not just any
		// function: removing a different reference would leave the original abort listener
		// attached to the signal. First require the registration to have happened at all,
		// so a missing registration cannot silently degrade to an undefined comparison.
		expect(addSpy).toHaveBeenCalledTimes(1)
		const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
		expect(typeof registeredListener).toBe("function")
		expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
		addSpy.mockRestore()
		removeSpy.mockRestore()
	})
})

describe("detachOnAbort", () => {
	it("resolves with the pending value when it settles before the signal aborts", async () => {
		const controller = new AbortController()

		await expect(withSettleGuard(detachOnAbort(Promise.resolve("done"), controller.signal))).resolves.toBe("done")
		expect(controller.signal.aborted).toBe(false)
	})

	it("rejects with the signal's own reason when the signal aborts first", async () => {
		const controller = new AbortController()
		const reason = new Error("caller gave up")
		// Never settles: the wait must end purely via the abort.
		const pending = new Promise<never>(() => {})
		const wait = detachOnAbort(pending, controller.signal)
		controller.abort(reason)

		// Not createAbortError(): the caller's reason must surface unchanged.
		await expect(withSettleGuard(wait)).rejects.toBe(reason)
	})

	it("rejects with the default AbortError reason when abort() carries no reason", async () => {
		const controller = new AbortController()
		const wait = detachOnAbort(new Promise<never>(() => {}), controller.signal)
		controller.abort()

		await expect(withSettleGuard(wait)).rejects.toMatchObject({ name: "AbortError" })
	})

	it("rejects immediately when the signal is already aborted", async () => {
		const controller = new AbortController()
		const reason = new Error("caller gave up")
		controller.abort(reason)

		// An already-aborted signal never fires its listener, so waiting would hang.
		await expect(withSettleGuard(detachOnAbort(new Promise<never>(() => {}), controller.signal))).rejects.toBe(
			reason,
		)
	})

	it("does not attach a listener when the signal is already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")

		await expect(withSettleGuard(detachOnAbort(Promise.resolve("done"), controller.signal))).rejects.toBeDefined()

		expect(addSpy).not.toHaveBeenCalled()
		addSpy.mockRestore()
	})

	it("does not leave a rejecting pending unhandled when the signal is already aborted", async () => {
		// The pre-aborted branch never consumes `pending`, so it must still
		// handle a rejection or it surfaces as unhandled.
		const controller = new AbortController()
		controller.abort()
		const pending = Promise.reject(new Error("shared fetch failed"))

		const unhandled: unknown[] = []
		const onUnhandledRejection = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandledRejection)
		try {
			await expect(withSettleGuard(detachOnAbort(pending, controller.signal))).rejects.toBeDefined()

			// Node reports an unhandled rejection only after the microtask queue drains.
			await flushMacrotasks()
			expect(unhandled).toHaveLength(0)
		} finally {
			process.off("unhandledRejection", onUnhandledRejection)
		}
	})

	it("propagates the pending rejection when the signal stays active", async () => {
		const controller = new AbortController()
		const boom = new Error("shared fetch failed")

		await expect(withSettleGuard(detachOnAbort(Promise.reject(boom), controller.signal))).rejects.toBe(boom)
	})

	it("detaches the abort listener once the pending settles", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

		await expect(withSettleGuard(detachOnAbort(Promise.resolve("done"), controller.signal))).resolves.toBe("done")

		// Must remove the exact registered listener, not just any function.
		expect(addSpy).toHaveBeenCalledTimes(1)
		const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
		expect(typeof registeredListener).toBe("function")
		expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
		addSpy.mockRestore()
		removeSpy.mockRestore()
	})

	it("detaches the abort listener when the pending rejects", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
		const lookupError = new Error("shared fetch failed")

		await expect(withSettleGuard(detachOnAbort(Promise.reject(lookupError), controller.signal))).rejects.toBe(
			lookupError,
		)

		expect(addSpy).toHaveBeenCalledTimes(1)
		const registeredListener = addSpy.mock.calls[0]?.[1] as EventListener | undefined
		expect(typeof registeredListener).toBe("function")
		expect(removeSpy).toHaveBeenCalledWith("abort", registeredListener)
		addSpy.mockRestore()
		removeSpy.mockRestore()
	})

	it("leaves the shared pending running after this waiter detaches", async () => {
		// Aborting one caller must not cancel work other callers still await.
		const controller = new AbortController()
		let resolveShared: (value: string) => void = () => {}
		const shared = new Promise<string>((resolve) => {
			resolveShared = resolve
		})
		const wait = detachOnAbort(shared, controller.signal)
		controller.abort(new Error("caller gave up"))

		await expect(withSettleGuard(wait)).rejects.toThrow("caller gave up")

		resolveShared("late value")
		await expect(shared).resolves.toBe("late value")
	})
})

describe("resolveModelWithAbort", () => {
	it("fast-fails with the provider abort error when the signal is already aborted", async () => {
		const controller = new AbortController()
		controller.abort()
		let lookupRan = false

		await expect(
			withSettleGuard(
				resolveModelWithAbort(
					async () => {
						lookupRan = true
						return "model"
					},
					controller.signal,
					"TestProvider",
				),
			),
		).rejects.toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
		// The entry guard must run before the lookup starts at all.
		expect(lookupRan).toBe(false)
	})

	it("resolves the model when no abort signal is present", async () => {
		await expect(resolveModelWithAbort(async () => "model", undefined, "TestProvider")).resolves.toBe("model")
	})

	it("propagates a raw resolution failure unchanged when no abort signal is present", async () => {
		const boom = new Error("lookup failed")

		await expect(
			resolveModelWithAbort(
				async () => {
					throw boom
				},
				undefined,
				"TestProvider",
			),
		).rejects.toBe(boom)
	})

	it("rejects with the provider abort error when the signal aborts while resolution is pending", async () => {
		const controller = new AbortController()
		let release: (value: string) => void = () => {}
		const pending = new Promise<string>((resolve) => {
			release = resolve
		})
		const race = withSettleGuard(resolveModelWithAbort(async () => pending, controller.signal, "TestProvider"))

		void flushMacrotasks().then(() => controller.abort())

		await expect(race).rejects.toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
		// A late resolution after the abort won the race must not surface.
		release("late model")
	})

	it("normalizes an abort-flavored resolution failure to the provider abort error", async () => {
		const controller = new AbortController()
		const abortFlavored = new Error("The operation was aborted.")
		abortFlavored.name = "AbortError"

		const error = await resolveModelWithAbort(
			async () => {
				throw abortFlavored
			},
			controller.signal,
			"TestProvider",
		).catch((caught: unknown) => caught)

		expect(error).not.toBe(abortFlavored)
		expect(error).toMatchObject({
			name: "AbortError",
			message: "The TestProvider request was aborted",
		})
	})

	it("propagates non-abort resolution failures unchanged when a signal is present", async () => {
		const controller = new AbortController()
		const boom = new Error("lookup failed")

		await expect(
			withSettleGuard(
				resolveModelWithAbort(
					async () => {
						throw boom
					},
					controller.signal,
					"TestProvider",
				),
			),
		).rejects.toBe(boom)
	})
})

describe("abort-signal utilities", () => {
	describe("mergeAbortSignalAndTimeout", () => {
		it("returns undefined when no signal or positive timeout is provided", () => {
			expect(mergeAbortSignalAndTimeout(undefined, 0)).toBeUndefined()
			expect(mergeAbortSignalAndTimeout(undefined, -1)).toBeUndefined()
			expect(mergeAbortSignalAndTimeout(undefined, NaN)).toBeUndefined()
			expect(mergeAbortSignalAndTimeout()).toBeUndefined()
		})

		it("forwards external signal directly when timeout is disabled", () => {
			const controller = new AbortController()

			expect(mergeAbortSignalAndTimeout(controller.signal, -1)).toBe(controller.signal)
			expect(mergeAbortSignalAndTimeout(controller.signal, NaN)).toBe(controller.signal)
			expect(mergeAbortSignalAndTimeout(controller.signal)).toBe(controller.signal)
		})

		it("creates a self-managed timeout signal when only positive timeout is provided", async () => {
			const result = mergeAbortSignalAndTimeout(undefined, 50)

			expect(result).toBeInstanceOf(AbortSignal)
			expect(result?.aborted).toBe(false)

			await vi.waitFor(() => expect(result?.aborted).toBe(true))
		})

		it("merges external signal and timeout signal", () => {
			const controller = new AbortController()

			const result = mergeAbortSignalAndTimeout(controller.signal, 100)

			expect(result).toBeInstanceOf(AbortSignal)
			expect(result).not.toBe(controller.signal)
			expect(result?.aborted).toBe(false)

			controller.abort()

			expect(result?.aborted).toBe(true)
		})

		it("aborts via timeout alone when the external signal stays active", async () => {
			const controller = new AbortController()

			const result = mergeAbortSignalAndTimeout(controller.signal, 50)

			expect(result).not.toBe(controller.signal)
			expect(result?.aborted).toBe(false)

			await vi.waitFor(() => expect(result?.aborted).toBe(true))
		})

		it("treats a non-finite timeoutMs as no timeout", () => {
			const controller = new AbortController()

			// Infinity must not reach AbortSignal.timeout(), which throws
			// ERR_OUT_OF_RANGE for non-integer delays.
			expect(() => mergeAbortSignalAndTimeout(undefined, Infinity)).not.toThrow()
			expect(mergeAbortSignalAndTimeout(undefined, Infinity)).toBeUndefined()
			expect(mergeAbortSignalAndTimeout(controller.signal, Infinity)).toBe(controller.signal)
		})

		it("caps an overflowing timeoutMs instead of aborting immediately", async () => {
			// Node clamps AbortSignal.timeout delays above 2^31-1 ms to 1 ms;
			// the helper caps the delay so an overflowing timeout does not abort
			// the request within the first millisecond.
			const result = mergeAbortSignalAndTimeout(undefined, 2_147_483_648)

			expect(result).toBeInstanceOf(AbortSignal)
			expect(result?.aborted).toBe(false)

			// eslint-disable-next-line no-restricted-globals -- a real native timer is the thing under test; fake timers do not drive AbortSignal.timeout
			await new Promise((resolve) => setTimeout(resolve, 20))
			expect(result?.aborted).toBe(false)
		})

		it("rounds a fractional timeoutMs up before scheduling", async () => {
			// Node validates AbortSignal.timeout delays as uint32: 1.5 or 0.5
			// would throw ERR_OUT_OF_RANGE. Pin the rounded delay that actually
			// reaches AbortSignal.timeout (1.5 -> 2, 0.5 -> 1, never 0) so a
			// round-down mutation reddens this test instead of still aborting
			// eventually.
			const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
			let result: AbortSignal | undefined
			let tiny: AbortSignal | undefined
			try {
				expect(() => {
					result = mergeAbortSignalAndTimeout(undefined, 1.5)
				}).not.toThrow()
				expect(timeoutSpy).toHaveBeenCalledWith(2)
				expect(() => {
					tiny = mergeAbortSignalAndTimeout(undefined, 0.5)
				}).not.toThrow()
				expect(timeoutSpy).toHaveBeenCalledWith(1)
			} finally {
				timeoutSpy.mockRestore()
			}
			expect(result).toBeInstanceOf(AbortSignal)
			expect(result?.aborted).toBe(false)
			expect(tiny).toBeInstanceOf(AbortSignal)
			await vi.waitFor(() => expect(result?.aborted).toBe(true))
		})
	})

	describe("mergeAbortSignals", () => {
		it("returns primary signal directly when secondary signal is absent", () => {
			const controller = new AbortController()

			const result = mergeAbortSignals(controller.signal)

			expect(result).toBe(controller.signal)
		})

		it("returns a merged signal when secondary signal is present", () => {
			const primaryController = new AbortController()
			const secondaryController = new AbortController()

			const result = mergeAbortSignals(primaryController.signal, secondaryController.signal)

			expect(result).not.toBe(primaryController.signal)
			expect(result).not.toBe(secondaryController.signal)
			expect(result.aborted).toBe(false)

			secondaryController.abort()

			expect(result.aborted).toBe(true)
		})

		it("aborts merged signal when primary signal is aborted", () => {
			const primaryController = new AbortController()
			const secondaryController = new AbortController()

			const result = mergeAbortSignals(primaryController.signal, secondaryController.signal)

			expect(result.aborted).toBe(false)

			primaryController.abort()

			expect(result.aborted).toBe(true)
		})

		it("returns an aborted signal when primary is already aborted", () => {
			const primaryController = new AbortController()
			const secondaryController = new AbortController()
			primaryController.abort()

			const result = mergeAbortSignals(primaryController.signal, secondaryController.signal)

			expect(result.aborted).toBe(true)
		})
	})

	describe("throwIfAborted", () => {
		it("does not throw when signal is undefined", () => {
			expect(() => throwIfAborted()).not.toThrow()
		})

		it("does not throw when signal is not aborted", () => {
			const controller = new AbortController()

			expect(() => throwIfAborted(controller.signal)).not.toThrow()
		})

		it("throws an AbortError when signal is already aborted", () => {
			const controller = new AbortController()
			controller.abort()

			let caught: unknown
			try {
				throwIfAborted(controller.signal)
			} catch (error) {
				caught = error
			}

			expect(caught).toBeInstanceOf(Error)
			expect((caught as Error).name).toBe("AbortError")
			expect((caught as Error).message).toBe("This operation was aborted")
		})
	})

	describe("isRequestAborted", () => {
		it("returns true when the caller signal is aborted", () => {
			const controller = new AbortController()
			controller.abort()

			expect(isRequestAborted(new Error("boom"), controller.signal)).toBe(true)
			expect(isRequestAborted(undefined, controller.signal)).toBe(true)
		})

		it("returns true for a native AbortError or the OpenAI SDK APIUserAbortError", () => {
			const native = new Error("This operation was aborted")
			native.name = "AbortError"
			expect(isRequestAborted(native)).toBe(true)

			const sdk = new Error("whatever")
			sdk.name = "APIUserAbortError"
			expect(isRequestAborted(sdk)).toBe(true)
		})

		it("matches the OpenAI SDK abort message exactly, not as a substring", () => {
			expect(isRequestAborted(new Error("Request was aborted."))).toBe(true)
			expect(isRequestAborted(new Error("Request was aborted"))).toBe(false)
			expect(isRequestAborted(new Error("Request was aborted. Please retry"))).toBe(false)
		})

		it("returns false for unrelated errors, nullish errors, and live signals", () => {
			expect(isRequestAborted(new Error("the abort failed"))).toBe(false)
			expect(isRequestAborted(undefined)).toBe(false)
			expect(isRequestAborted(null)).toBe(false)

			const controller = new AbortController()
			expect(isRequestAborted(new Error("boom"), controller.signal)).toBe(false)
		})

		it("requires an Error instance for the name and message checks", () => {
			// A plain object that merely looks like an abort must not be
			// classified as one: the instanceof guard keeps such failures
			// propagating unchanged so callers can inspect the real shape.
			const fakeAbort = { name: "AbortError", message: "Request was aborted." }
			expect(isRequestAborted(fakeAbort)).toBe(false)
			expect(isRequestAborted(Object.assign(Object.create(null), { name: "APIUserAbortError" }))).toBe(false)
			expect(isRequestAborted("Request was aborted.")).toBe(false)
		})
	})

	describe("createAbortError", () => {
		it("builds an error satisfying the Task.ts abort contract", () => {
			const error = createAbortError("LM Studio")

			expect(error).toBeInstanceOf(Error)
			expect(error.name).toBe("AbortError")
			expect(error.message).toBe("The LM Studio request was aborted")
		})

		it("interpolates the provider name", () => {
			expect(createAbortError("Qwen Code").message).toBe("The Qwen Code request was aborted")
		})

		it("returns a fresh error on each call", () => {
			expect(createAbortError("X")).not.toBe(createAbortError("X"))
		})
	})
})

describe("settleOnAbort", () => {
	it("returns the pending promise unchanged when the signal is undefined", async () => {
		expect(await settleOnAbort(Promise.resolve(42), undefined, "Test")).toBe(42)
	})

	it("rejects immediately when the signal is already aborted", async () => {
		// A listener registered on an already-aborted signal never fires,
		// so the aborted state must be checked up front; the pending work
		// keeps running (a helper that skipped the check would resolve
		// with the sentinel instead of rejecting).
		const controller = new AbortController()
		controller.abort()
		let releaseSentinel!: (value: number) => void
		const pending = new Promise<number>((resolve) => {
			releaseSentinel = resolve
		})

		let caught: unknown
		try {
			await settleOnAbort(pending, controller.signal, "Qwen Code")
		} catch (error) {
			caught = error
		}
		releaseSentinel(1)
		await flushMacrotasks() // let the sentinel arrive

		expect(caught).toBeInstanceOf(Error)
		expect((caught as Error).name).toBe("AbortError")
		expect((caught as Error).message).toBe("The Qwen Code request was aborted")
	})

	it("resolves with the pending value when it settles before the signal aborts", async () => {
		const controller = new AbortController()
		const pending = Promise.resolve(7)

		expect(await settleOnAbort(pending, controller.signal, "Test")).toBe(7)
	})

	it("does not leak an unhandled rejection when the signal is already aborted and pending rejects", async () => {
		// The early return hands the caller the abort error and never awaits
		// pending; without a rejection guard on pending, its rejection would
		// surface as an unhandled rejection (Vitest fails the file on those).
		const rejections: unknown[] = []
		const onUnhandled = (reason: unknown): void => {
			rejections.push(reason)
		}
		process.on("unhandledRejection", onUnhandled)
		try {
			const controller = new AbortController()
			controller.abort()
			const failure = new Error("load failed")

			let caught: unknown
			try {
				await settleOnAbort(Promise.reject(failure), controller.signal, "Test")
			} catch (error) {
				caught = error
			}
			await flushMacrotasks() // let any unhandledRejection fire

			expect(caught).toBeInstanceOf(Error)
			expect((caught as Error).name).toBe("AbortError")
			expect((caught as Error).message).toBe("The Test request was aborted")
			expect(rejections).toEqual([])
		} finally {
			process.off("unhandledRejection", onUnhandled)
		}
	})

	it("rejects with the abort contract error when the signal aborts before the pending promise settles", async () => {
		const controller = new AbortController()
		let resolvePending!: (value: number) => void
		const pending = new Promise<number>((resolve) => {
			resolvePending = resolve
		})
		const racing = settleOnAbort(pending, controller.signal, "LM Studio")
		controller.abort()

		let caught: unknown
		try {
			await racing
		} catch (error) {
			caught = error
		}
		resolvePending(1) // the underlying work still settles; it must not leak a rejection

		expect(caught).toBeInstanceOf(Error)
		expect((caught as Error).name).toBe("AbortError")
		expect((caught as Error).message).toBe("The LM Studio request was aborted")
	})

	it("removes the abort listener once the pending promise settles", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

		expect(await settleOnAbort(Promise.resolve("done"), controller.signal, "Test")).toBe("done")

		expect(addSpy).toHaveBeenCalledTimes(1) // the wait registered a listener on this signal
		expect(removeSpy).toHaveBeenCalledTimes(1)
		// The exact registered listener must be removed — removing a
		// different function would leave the real one attached.
		expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1])
	})

	it("removes the abort listener when the pending promise settles after an abort", async () => {
		const controller = new AbortController()
		let resolvePending!: (value: number) => void
		const pending = new Promise<number>((resolve) => {
			resolvePending = resolve
		})
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
		const racing = settleOnAbort(pending, controller.signal, "Test")
		controller.abort()

		let caught: unknown
		try {
			await racing
		} catch (error) {
			caught = error
		}
		resolvePending(1) // settles the underlying work, which triggers the cleanup
		await Promise.resolve()

		expect(caught).toBeInstanceOf(Error)
		expect((caught as Error).name).toBe("AbortError")
		expect(addSpy).toHaveBeenCalledTimes(1) // the wait registered a listener on this signal
		expect(removeSpy).toHaveBeenCalledTimes(1)
		// The exact registered listener must be removed — removing a
		// different function would leave the real one attached.
		expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1])
	})

	it("removes the abort listener from the abort callback when the pending promise never settles", async () => {
		// A pending promise that never settles must not pin the listener: the
		// abort callback itself has to detach it, or a long-lived (shared)
		// signal accumulates one listener per cancelled request.
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
		const pending = new Promise<number>(() => {})
		const racing = settleOnAbort(pending, controller.signal, "Test")
		controller.abort()

		let caught: unknown
		try {
			await racing
		} catch (error) {
			caught = error
		}

		expect(caught).toBeInstanceOf(Error)
		expect((caught as Error).name).toBe("AbortError")
		expect(removeSpy).toHaveBeenCalledTimes(1)
		expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1])
	})

	it("propagates a pending promise rejection unchanged and detaches the abort listener", async () => {
		const controller = new AbortController()
		const addSpy = vi.spyOn(controller.signal, "addEventListener")
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
		const failure = new Error("count failed")

		let caught: unknown
		try {
			await settleOnAbort(Promise.reject(failure), controller.signal, "Test")
		} catch (error) {
			caught = error
		}

		expect(caught).toBe(failure)
		// The rejection path must detach the listener too: a leaked listener
		// would keep this helper's closure alive for the life of the signal.
		expect(addSpy).toHaveBeenCalledTimes(1) // the wait registered a listener on this signal
		expect(removeSpy).toHaveBeenCalledTimes(1)
		expect(removeSpy).toHaveBeenCalledWith("abort", addSpy.mock.calls[0]?.[1])
	})
})
describe("bridgeExternalAbortSignal", () => {
	it("returns an undefined signal and a noop dispose without an external signal", () => {
		const { signal, dispose } = bridgeExternalAbortSignal()
		expect(signal).toBeUndefined()
		expect(() => dispose()).not.toThrow()
	})

	it("returns an already-aborted signal when the external signal is aborted", () => {
		const controller = new AbortController()
		controller.abort()
		const { signal, dispose } = bridgeExternalAbortSignal(controller.signal)
		expect(signal?.aborted).toBe(true)
		expect(() => dispose()).not.toThrow()
	})

	it("aborts the per-request signal when the external signal aborts", () => {
		const controller = new AbortController()
		const { signal } = bridgeExternalAbortSignal(controller.signal)
		expect(signal?.aborted).toBe(false)
		controller.abort()
		expect(signal?.aborted).toBe(true)
	})

	it("detaches the retained listener on dispose", () => {
		const controller = new AbortController()
		const addSpy = vitest.spyOn(controller.signal, "addEventListener")
		const removeSpy = vitest.spyOn(controller.signal, "removeEventListener")

		const { signal, dispose } = bridgeExternalAbortSignal(controller.signal)

		expect(addSpy).toHaveBeenCalledTimes(1)
		const [event, listener, opts] = addSpy.mock.calls[0]
		expect(event).toBe("abort")
		expect(opts).toEqual({ once: true })

		dispose()
		expect(removeSpy).toHaveBeenCalledTimes(1)
		expect(removeSpy).toHaveBeenCalledWith("abort", listener)

		// After dispose the bridge no longer forwards aborts: the per-request
		// signal stays live, proving the exact retained callback was detached.
		controller.abort()
		expect(signal?.aborted).toBe(false)
	})

	it("hands back a request-local controller when there is no external signal", () => {
		const bridge = bridgeExternalAbortSignal()
		expect(bridge.signal).toBeUndefined()
		// Providers like lm-studio and qwen-code need a signal for their own races even
		// when the caller passed none; the controller is that signal.
		expect(bridge.controller.signal.aborted).toBe(false)
		bridge.controller.abort()
		expect(bridge.controller.signal.aborted).toBe(true)
	})

	it("hands back the caller's controller without an external signal and never runs the hook", () => {
		const requestController = new AbortController()
		const hook = vitest.fn()
		// A provider that keeps its own controller can pass it even when the caller
		// gave no signal at all; the bridge must return that same handle and must not
		// invent a cancellation the caller never asked for.
		const bridge = bridgeExternalAbortSignal(undefined, { controller: requestController, onAbort: hook })
		expect(bridge.controller).toBe(requestController)
		expect(bridge.signal).toBeUndefined()
		bridge.dispose()
		expect(hook).not.toHaveBeenCalled()
		expect(requestController.signal.aborted).toBe(false)
	})

	it("returns the signal of the controller it created", () => {
		const external = new AbortController()
		const bridge = bridgeExternalAbortSignal(external.signal)
		expect(bridge.signal).toBe(bridge.controller.signal)
	})

	it("bridges onto a caller-supplied controller instead of creating one", () => {
		const external = new AbortController()
		const requestController = new AbortController()
		const bridge = bridgeExternalAbortSignal(external.signal, { controller: requestController })
		// openai-native keeps its class-level controller as the stop-button handle; the
		// bridge must abort that same controller, not a private one.
		expect(bridge.controller).toBe(requestController)
		expect(bridge.signal).toBe(requestController.signal)
		external.abort()
		expect(requestController.signal.aborted).toBe(true)
	})

	it("runs the onAbort hook once, after the request signal aborts", () => {
		const external = new AbortController()
		const requestController = new AbortController()
		const reason = new Error("caller stop")
		const seen: { calls: number; abortedDuringHook: boolean; hookReason: unknown } = {
			calls: 0,
			abortedDuringHook: false,
			hookReason: undefined,
		}
		// Providers pass their own controller exactly this way, so the hook can observe
		// it directly instead of a mutable local.
		const bridge = bridgeExternalAbortSignal(external.signal, {
			controller: requestController,
			onAbort: (hookReason) => {
				seen.calls += 1
				seen.abortedDuringHook = requestController.signal.aborted
				seen.hookReason = hookReason
			},
		})
		external.abort(reason)
		expect(seen.calls).toBe(1)
		// A hook that threw must never be the reason a request signal stays un-settled,
		// so the controller aborts first.
		expect(seen.abortedDuringHook).toBe(true)
		expect(seen.hookReason).toBe(reason)
		// The request signal keeps the caller's reason: the hook and the signal
		// see the same value.
		expect(bridge.controller.signal.reason).toBe(reason)
	})

	it("keeps aborting and detaching when a live-path onAbort hook throws", () => {
		const external = new AbortController()
		const requestController = new AbortController()
		const hookError = new Error("hook blew up")
		const warnSpy = vitest.spyOn(console, "warn").mockImplementation(() => {})
		const addSpy = vitest.spyOn(external.signal, "addEventListener")
		const removeSpy = vitest.spyOn(external.signal, "removeEventListener")
		let bridge: ReturnType<typeof bridgeExternalAbortSignal> | undefined
		let warnCalls: unknown[][] = []
		let addCalls: unknown[][] = []
		let removeCalls: unknown[][] = []
		try {
			bridge = bridgeExternalAbortSignal(external.signal, {
				controller: requestController,
				onAbort: () => {
					throw hookError
				},
			})
			// The bridge attaches the relay with `once: true`, which is what makes a
			// later external abort reach this request at most once.
			addCalls = addSpy.mock.calls.map((call) => [...call])
			// The listener runs the hook, so a throw there used to surface only as an
			// uncaught error while the caller kept dispose by accident of ordering.
			expect(() => external.abort(new Error("caller stop"))).not.toThrow()
			// Read the record before mockRestore clears it.
			warnCalls = warnSpy.mock.calls.map((call) => [...call])
		} finally {
			bridge?.dispose()
			removeCalls = removeSpy.mock.calls.map((call) => [...call])
			warnSpy.mockRestore()
			addSpy.mockRestore()
			removeSpy.mockRestore()
		}
		expect(addCalls.length).toBe(1)
		expect(addCalls[0]?.[0]).toBe("abort")
		expect(addCalls[0]?.[2]).toEqual({ once: true })
		expect(requestController.signal.aborted).toBe(true)
		expect(warnCalls.length).toBe(1)
		expect(warnCalls[0]?.[1]).toBe(hookError)
		expect(removeCalls.length).toBe(1)
		expect(removeCalls[0]?.[0]).toBe("abort")
		// dispose must remove the same function that was registered; a different
		// callback would pass the two assertions above.
		expect(removeCalls[0]?.[1]).toBe(addCalls[0]?.[1])
	})

	it("still hands back dispose when the pre-aborted path throws in onAbort", () => {
		const external = new AbortController()
		const reason = new Error("already stopped")
		const hookError = new Error("hook blew up")
		const warnSpy = vitest.spyOn(console, "warn").mockImplementation(() => {})
		let bridge: ReturnType<typeof bridgeExternalAbortSignal> | undefined
		let warnCalls: unknown[][] = []
		try {
			external.abort(reason)
			bridge = bridgeExternalAbortSignal(external.signal, {
				onAbort: () => {
					throw hookError
				},
			})
			// Read the record before mockRestore clears it.
			warnCalls = warnSpy.mock.calls.map((call) => [...call])
		} finally {
			warnSpy.mockRestore()
		}
		// Before the guard this call never returned on this path, so the caller had no
		// dispose and the hook's exception escaped into the caller's own stack.
		expect(bridge).toBeDefined()
		expect(typeof bridge?.dispose).toBe("function")
		expect(bridge?.controller.signal.aborted).toBe(true)
		expect(warnCalls.length).toBe(1)
		expect(warnCalls[0]?.[1]).toBe(hookError)
		bridge?.dispose()
	})

	it("catches rejected promises returned by onAbort without unhandled rejections", async () => {
		const external = new AbortController()
		const hookError = new Error("async hook blew up")
		const warnSpy = vitest.spyOn(console, "warn").mockImplementation(() => {})
		const unhandled: unknown[] = []
		const onUnhandledRejection = (reason: unknown) => unhandled.push(reason)
		process.on("unhandledRejection", onUnhandledRejection)
		let bridge: ReturnType<typeof bridgeExternalAbortSignal> | undefined
		let warnCalls: unknown[][] = []
		try {
			bridge = bridgeExternalAbortSignal(external.signal, {
				onAbort: async () => {
					throw hookError
				},
			})
			external.abort()
			await flushMacrotasks()
			warnCalls = warnSpy.mock.calls.map((call) => [...call])
		} finally {
			process.off("unhandledRejection", onUnhandledRejection)
			warnSpy.mockRestore()
			bridge?.dispose()
		}

		expect(bridge?.controller.signal.aborted).toBe(true)
		expect(unhandled).toHaveLength(0)
		expect(warnCalls).toHaveLength(1)
		expect(warnCalls[0]?.[1]).toBe(hookError)
	})

	it("runs the onAbort hook when the external signal was already aborted", () => {
		const external = new AbortController()
		const reason = new Error("already stopped")
		external.abort(reason)
		const requestController = new AbortController()
		const seen: { calls: number; abortedDuringHook: boolean; hookReason: unknown } = {
			calls: 0,
			abortedDuringHook: false,
			hookReason: undefined,
		}
		// native-ollama aborts its client and vscode-lm cancels its token source on the
		// same signal: a caller that stopped before we started must reach that side
		// effect too, not only the live-abort path.
		const bridge = bridgeExternalAbortSignal(external.signal, {
			controller: requestController,
			onAbort: (hookReason) => {
				seen.calls += 1
				// Observing the flag from inside the hook is the only assertion that can
				// fail if notify ever runs before controller.abort(); checking the flag
				// afterwards passes either way.
				seen.abortedDuringHook = requestController.signal.aborted
				seen.hookReason = hookReason
			},
		})
		expect(bridge.controller.signal.aborted).toBe(true)
		// The caller gets the very signal the bridge aborted: on this path a different
		// (also-aborted) signal would pass every assertion above but be a different object.
		expect(bridge.signal).toBe(bridge.controller.signal)
		expect(seen.calls).toBe(1)
		expect(seen.abortedDuringHook).toBe(true)
		expect(seen.hookReason).toBe(reason)
		// The pre-aborted path keeps the caller's reason on the request signal too.
		expect(requestController.signal.reason).toBe(reason)
	})

	it("runs the hook once when the external signal aborts after the caller aborted the controller", () => {
		const external = new AbortController()
		const requestController = new AbortController()
		const hook = vitest.fn()
		const bridge = bridgeExternalAbortSignal(external.signal, { controller: requestController, onAbort: hook })
		const callerReason = new Error("stop button")
		const externalReason = new Error("external stop")
		// The caller's own stop is not the external signal: the hook follows the
		// external abort and must still run once when that abort lands.
		requestController.abort(callerReason)
		external.abort(externalReason)
		expect(hook).toHaveBeenCalledTimes(1)
		// The hook receives the external reason. The request signal keeps the reason of
		// the first abort, which was the caller's own stop.
		expect(hook).toHaveBeenCalledWith(externalReason)
		expect(requestController.signal.reason).toBe(callerReason)
		expect(bridge.controller.signal.aborted).toBe(true)
		bridge.dispose()
	})

	it("neither aborts nor runs the hook for an abort that lands after dispose", () => {
		const external = new AbortController()
		const hook = vitest.fn()
		const bridge = bridgeExternalAbortSignal(external.signal, { onAbort: hook })
		bridge.dispose()
		external.abort()
		expect(hook).not.toHaveBeenCalled()
		expect(bridge.controller.signal.aborted).toBe(false)
	})
})

describe("hasUsableTimeout", () => {
	it("accepts only finite positive values", () => {
		expect(hasUsableTimeout(1)).toBe(true)
		expect(hasUsableTimeout(50)).toBe(true)
		expect(hasUsableTimeout(12.5)).toBe(true)
	})

	it("rejects values the SDK timeout option cannot take", () => {
		expect(hasUsableTimeout(undefined)).toBe(false)
		expect(hasUsableTimeout(0)).toBe(false)
		expect(hasUsableTimeout(-5)).toBe(false)
		expect(hasUsableTimeout(Number.NaN)).toBe(false)
		expect(hasUsableTimeout(Number.POSITIVE_INFINITY)).toBe(false)
	})
})

describe("toSdkTimeoutMs", () => {
	it("rounds fractional delays up", () => {
		expect(toSdkTimeoutMs(1500.4)).toBe(1501)
		expect(toSdkTimeoutMs(1)).toBe(1)
	})

	it("caps delays above the maximum Node timer delay", () => {
		expect(toSdkTimeoutMs(MAX_TIMEOUT_MS)).toBe(MAX_TIMEOUT_MS)
		expect(toSdkTimeoutMs(MAX_TIMEOUT_MS + 1)).toBe(MAX_TIMEOUT_MS)
	})
})

describe("abort-signal module surface", () => {
	it("does not re-declare the timeout error next to the phase-aware one", async () => {
		// request-timeout.ts is the error's only home. A second definition here - or a
		// re-export of it - is what this unit removed, and it would let the two drift again.
		const abortSignalModule = await import("../abort-signal")
		expect("createTimeoutError" in abortSignalModule).toBe(false)
	})
})

describe("isTimeoutAbort", () => {
	it("is true when the timeout aborted first and the caller aborted later", () => {
		// Both orders must classify the same way: the merged signal retains the reason of the
		// first abort, so a timeout that fired first stays a deadline even after a caller stop.
		// The signal under test is the real merge, because "the merged signal keeps the first
		// reason" is the premise of this classification - two unlinked controllers pass even if
		// the merge stops preserving it.
		const timeout = new AbortController()
		const caller = new AbortController()
		const merged = mergeAbortSignals(timeout.signal, caller.signal)
		timeout.abort(createTimeoutError("Qwen Code", "completion request"))
		caller.abort()

		expect(isTimeoutAbort(merged)).toBe(true)
	})

	it("is false when the caller aborted first and the merged signal kept the caller reason", () => {
		const timeout = new AbortController()
		const caller = new AbortController()
		const merged = mergeAbortSignals(timeout.signal, caller.signal)
		caller.abort(new Error("user stop"))
		timeout.abort(createTimeoutError("Qwen Code", "completion request"))

		expect(isTimeoutAbort(merged)).toBe(false)
	})

	it("is false when the request was aborted for a non-timeout reason", () => {
		const request = new AbortController()
		request.abort(new Error("shutdown"))

		expect(isTimeoutAbort(request.signal)).toBe(false)
	})

	it("is false, and does not throw, when the abort reason is null", () => {
		// controller.abort(null) stores null as the reason: the optional chain on
		// requestSignal.reason in isTimeoutAbort is load-bearing, and no other case here
		// reaches it with a reason that has no properties at all.
		const request = new AbortController()
		request.abort(null)

		expect(isTimeoutAbort(request.signal)).toBe(false)
	})

	it("is false without an aborted request signal", () => {
		expect(isTimeoutAbort(undefined)).toBe(false)
		expect(isTimeoutAbort(new AbortController().signal)).toBe(false)
	})
})
