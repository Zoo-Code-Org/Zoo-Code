import { afterEach, describe, expect, it } from "vitest"

import {
	getZooRemoteControlAvailable,
	isZooRemoteControlSessionActive,
	isZooRemoteControlTaskConsented,
	setZooRemoteControlAvailable,
	setZooRemoteControlConsentedTasks,
} from "../availability.js"

describe("availability", () => {
	afterEach(() => {
		setZooRemoteControlAvailable(false)
		setZooRemoteControlConsentedTasks([])
	})

	it("reports unavailable until set, then the value set", () => {
		expect(getZooRemoteControlAvailable()).toBe(false)
		setZooRemoteControlAvailable(true)
		expect(getZooRemoteControlAvailable()).toBe(true)
		setZooRemoteControlAvailable(false)
		expect(getZooRemoteControlAvailable()).toBe(false)
	})

	it("knows only the tasks most recently shared", () => {
		setZooRemoteControlConsentedTasks(["t1", "t2"])
		expect(isZooRemoteControlTaskConsented("t1")).toBe(true)
		expect(isZooRemoteControlTaskConsented("t2")).toBe(true)
		expect(isZooRemoteControlTaskConsented("t3")).toBe(false)
		expect(isZooRemoteControlTaskConsented("")).toBe(false)
		expect(isZooRemoteControlTaskConsented(undefined)).toBe(false)

		setZooRemoteControlConsentedTasks(new Set(["t3"]))
		expect(isZooRemoteControlTaskConsented("t1")).toBe(false)
		expect(isZooRemoteControlTaskConsented("t3")).toBe(true)

		setZooRemoteControlConsentedTasks([])
		expect(isZooRemoteControlTaskConsented("t3")).toBe(false)
	})

	it("has an active session while any task is shared", () => {
		expect(isZooRemoteControlSessionActive()).toBe(false)
		setZooRemoteControlConsentedTasks(["t1"])
		expect(isZooRemoteControlSessionActive()).toBe(true)
		setZooRemoteControlConsentedTasks([])
		expect(isZooRemoteControlSessionActive()).toBe(false)
	})

	it("keeps its own copy of the shared tasks", () => {
		const shared = new Set(["t1"])
		setZooRemoteControlConsentedTasks(shared)
		shared.add("t2")
		expect(isZooRemoteControlTaskConsented("t2")).toBe(false)
	})
})
