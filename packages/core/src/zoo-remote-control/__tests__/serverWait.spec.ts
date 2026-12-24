import { describe, expect, it } from "vitest"

import { ZooRemoteServerWait } from "../serverWait.js"

function setup() {
	let now = 1_000_000
	const logs: string[] = []
	const wait = new ZooRemoteServerWait(
		() => now,
		(message) => logs.push(message),
	)
	return {
		wait,
		logs,
		advance: (ms: number) => {
			now += ms
		},
	}
}

/** Milliseconds until canCall() turns true, checked one millisecond at a time around each boundary. */
function waitLength(wait: ZooRemoteServerWait, advance: (ms: number) => void) {
	let waited = 0
	while (!wait.canCall()) {
		advance(1)
		waited += 1
	}
	return waited
}

describe("ZooRemoteServerWait", () => {
	it("starts reachable and callable", () => {
		const { wait } = setup()
		expect(wait.available).toBe(true)
		expect(wait.canCall()).toBe(true)
	})

	it("after a reset allows calls but reports the server reachable only once one succeeds", () => {
		const { wait, logs } = setup()
		wait.reset()
		expect(wait.canCall()).toBe(true)
		expect(wait.available).toBe(false)

		expect(wait.record({ ok: true, status: 200 })).toBe("success")
		expect(wait.available).toBe(true)
		expect(logs).toEqual([])
	})

	it("waits 1s, 2s, 4s, … up to a minute on retryable failures and logs the wait once", () => {
		const { wait, logs, advance } = setup()
		const waits: number[] = []
		for (let attempt = 0; attempt < 8; attempt += 1) {
			expect(wait.record({ ok: false, status: 503 })).toBe("retry")
			waits.push(waitLength(wait, advance))
		}
		expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
		expect(logs).toEqual(["[ZooRemoteControl] server unavailable (503), retrying in 1s"])
	})

	it("reports the server unreachable only once a retry wait reaches 8s", () => {
		const { wait, advance } = setup()
		const available: boolean[] = []
		for (let attempt = 0; attempt < 4; attempt += 1) {
			wait.record({ ok: false, status: 500 })
			available.push(wait.available)
			waitLength(wait, advance)
		}
		expect(available).toEqual([true, true, true, false])
	})

	it.each([
		[undefined, "network error"],
		[0, "network error"],
		[408, "408"],
		[429, "429"],
		[502, "502"],
	])("retries status %s and names it %s in the log", (status, reason) => {
		const { wait, logs } = setup()
		expect(wait.record({ ok: false, status })).toBe("retry")
		expect(logs).toEqual([`[ZooRemoteControl] server unavailable (${reason}), retrying in 1s`])
	})

	it("logs again when the reason changes and once when the server is reachable again", () => {
		const { wait, logs, advance } = setup()
		wait.record({ ok: false, status: 500 })
		advance(1_000)
		wait.record({ ok: false, status: 429 })
		advance(2_000)
		wait.record({ ok: true, status: 200 })
		wait.record({ ok: true, status: 200 })
		expect(logs).toEqual([
			"[ZooRemoteControl] server unavailable (500), retrying in 1s",
			"[ZooRemoteControl] server unavailable (429), retrying in 2s",
			"[ZooRemoteControl] server reachable again",
		])
	})

	it("starts the retry sequence over after a success", () => {
		const { wait, advance } = setup()
		wait.record({ ok: false, status: 500 })
		advance(1_000)
		wait.record({ ok: false, status: 500 })
		advance(2_000)
		wait.record({ ok: true, status: 200 })
		expect(wait.canCall()).toBe(true)
		wait.record({ ok: false, status: 500 })
		expect(waitLength(wait, advance)).toBe(1_000)
	})

	it("pauses a minute when the endpoint is not found", () => {
		const { wait, logs, advance } = setup()
		expect(wait.record({ ok: false, status: 404 })).toBe("paused")
		expect(wait.available).toBe(false)
		expect(waitLength(wait, advance)).toBe(60_000)
		expect(logs).toEqual(["[ZooRemoteControl] server unavailable (404), retrying in 60s"])
	})

	it("pauses 30s when the account is out of credit, keeping the session", () => {
		const { wait, logs, advance } = setup()
		expect(wait.record({ ok: false, status: 402 })).toBe("paused")
		expect(wait.available).toBe(false)
		expect(waitLength(wait, advance)).toBe(30_000)
		expect(logs).toEqual(["[ZooRemoteControl] server unavailable (402), retrying in 30s"])
	})

	it("ends a pause early once a request succeeds", () => {
		const { wait } = setup()
		wait.record({ ok: false, status: 404 })
		wait.record({ ok: true, status: 200 })
		expect(wait.canCall()).toBe(true)
		expect(wait.available).toBe(true)
	})

	it.each([404, 503])("keeps waiting after a %s when a request sent before it succeeds late", async (status) => {
		const { wait } = setup()
		let answer!: (result: { ok: boolean; status: number }) => void
		const early = wait.track(() => new Promise<{ ok: boolean; status: number }>((resolve) => (answer = resolve)))
		wait.record(await wait.track(async () => ({ ok: false, status })))
		answer({ ok: true, status: 200 })
		expect(wait.record(await early)).toBe("success")
		expect(wait.canCall()).toBe(false)

		wait.record(await wait.track(async () => ({ ok: true, status: 200 })))
		expect(wait.canCall()).toBe(true)
	})

	it("keeps waiting after two failures of different kinds when a request sent before both succeeds late", async () => {
		const { wait, advance } = setup()
		let answer!: (result: { ok: boolean; status: number }) => void
		const early = wait.track(() => new Promise<{ ok: boolean; status: number }>((resolve) => (answer = resolve)))
		wait.record(await wait.track(async () => ({ ok: false, status: 503 })))
		wait.record(await wait.track(async () => ({ ok: false, status: 404 })))
		answer({ ok: true, status: 200 })
		expect(wait.record(await early)).toBe("success")
		advance(1_000)
		expect(wait.canCall()).toBe(false)

		wait.record(await wait.track(async () => ({ ok: true, status: 200 })))
		expect(wait.canCall()).toBe(true)
	})

	it.each([
		[404, 402],
		[402, 404],
	])("keeps the longer pause when a %s and then a %s arrive a second apart", (first, second) => {
		const { wait, advance } = setup()
		wait.record({ ok: false, status: first })
		advance(1_000)
		wait.record({ ok: false, status: second })
		expect(waitLength(wait, advance)).toBe(first === 404 ? 59_000 : 60_000)
	})

	it("ends the wait on a success even when a rejected request was answered meanwhile", async () => {
		const { wait } = setup()
		wait.record({ ok: false, status: 404 })
		const recovery = wait.track(async () => ({ ok: true, status: 200 }))
		expect(wait.record({ ok: false, status: 400 })).toBe("drop")
		wait.record(await recovery)
		expect(wait.canCall()).toBe(true)
	})

	it.each([401, 403])("refuses status %s without waiting", (status) => {
		const { wait, logs } = setup()
		expect(wait.record({ ok: false, status })).toBe("refused")
		expect(wait.canCall()).toBe(true)
		expect(wait.available).toBe(true)
		expect(logs).toEqual([])
	})

	it.each([400, 413, 422])("drops work the server rejects with %s without waiting", (status) => {
		const { wait, logs } = setup()
		expect(wait.record({ ok: false, status })).toBe("drop")
		expect(wait.canCall()).toBe(true)
		expect(wait.available).toBe(true)
		expect(logs).toEqual([])
	})

	it("reset clears an earlier wait and its logged reason", () => {
		const { wait, logs } = setup()
		wait.record({ ok: false, status: 404 })
		wait.record({ ok: false, status: 500 })
		wait.reset()
		expect(wait.canCall()).toBe(true)
		wait.record({ ok: false, status: 500 })
		expect(logs).toEqual([
			"[ZooRemoteControl] server unavailable (404), retrying in 60s",
			"[ZooRemoteControl] server unavailable (500), retrying in 1s",
			"[ZooRemoteControl] server unavailable (500), retrying in 1s",
		])
	})
})
