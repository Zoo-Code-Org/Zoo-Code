import { VSCodeAPIWrapper } from "../vscode"

const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")
const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage")

// Object.defineProperty with a partial descriptor silently drops writable /
// enumerable / accessor shape, so cleanup must write back the descriptor we
// captured at module load, not just the previous value.
const restoreGlobalProperty = (key: "crypto" | "localStorage", descriptor: PropertyDescriptor | undefined) => {
	if (descriptor) {
		Object.defineProperty(globalThis, key, descriptor)
	} else {
		Reflect.deleteProperty(globalThis, key)
	}
}

// Minimal Storage surface for VSCodeAPIWrapper browser fallback tests. Typed
// precisely (instead of casting to Storage) so each double only promises the
// members the wrapper actually touches.
interface MockStorage {
	getItem(key: string): string | null
	setItem(key: string, value: string): void
	removeItem(key: string): void
	clear(): void
}

const createMockStorage = (initialState: Record<string, string> = {}): MockStorage => {
	const state = { ...initialState }
	return {
		getItem: vi.fn((key: string) => state[key] ?? null),
		setItem: vi.fn((key: string, value: string) => {
			state[key] = value
		}),
		removeItem: vi.fn((key: string) => {
			delete state[key]
		}),
		clear: vi.fn(() => {
			for (const key of Object.keys(state)) {
				delete state[key]
			}
		}),
	}
}

describe("VSCodeAPIWrapper", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		restoreGlobalProperty("crypto", cryptoDescriptor)
		restoreGlobalProperty("localStorage", localStorageDescriptor)
	})

	it("reuses the persisted webview viewStateId when browser storage is available", () => {
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "persisted-view" }) }),
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("persisted-view")
	})

	it("replaces a stored Object.prototype member id with a generated one", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "generated-view") },
		})
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "constructor" }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// The host's setViewStateId rejects every Object.prototype member name; accepting
		// "constructor" here would make every launch message rejected and strand the
		// pre-launch entry under the temporary id forever.
		expect(wrapper.getViewStateId()).toBe("generated-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "generated-view" })
	})

	it("regenerates a persisted viewStateId longer than the host's accepted limit", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "generated-view") },
		})
		// The extension host refuses ids longer than MAX_VIEW_STATE_ID_LENGTH: reusing
		// such a stored id would strand every setViewStateId handoff.
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "a".repeat(65) }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()
		expect(wrapper.getViewStateId()).toBe("generated-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "generated-view" })
	})

	it("creates and persists a new viewStateId when storage has been cleared", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "generated-view") },
		})
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("generated-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "generated-view" })
	})

	it("falls back to in-memory state when browser storage access is restricted", () => {
		const randomUUID = vi.fn().mockReturnValueOnce("memory-view").mockReturnValueOnce("new-memory-view")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		const storage: MockStorage = {
			getItem: vi.fn(() => {
				throw new Error("storage denied")
			}),
			setItem: vi.fn(() => {
				throw new Error("storage denied")
			}),
			removeItem: vi.fn(() => {
				throw new Error("storage denied")
			}),
			clear: vi.fn(() => {
				throw new Error("storage denied")
			}),
		}
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("memory-view")
		expect(wrapper.getViewStateId()).toBe("memory-view")
		expect(randomUUID).toHaveBeenCalledTimes(1)
		expect(storage.getItem).toHaveBeenCalled()
		expect(storage.setItem).toHaveBeenCalled()
		expect(storage.getItem).toHaveBeenCalledWith("vscodeState")
		expect(storage.setItem).toHaveBeenCalledWith("vscodeState", JSON.stringify({ viewStateId: "memory-view" }))
	})

	it("falls back to a timestamp-random id when crypto.randomUUID is unavailable", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: {},
		})
		vi.spyOn(Date, "now").mockReturnValue(1700000000000)
		vi.spyOn(Math, "random").mockReturnValue(0.987654321)
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// 1700000000000.toString(36) === "loyw3v28" and (0.987654321).toString(36) ===
		// "0.zk00000ytu", so the deterministic fallback id drops the "0." prefix.
		expect(wrapper.getViewStateId()).toBe("loyw3v28-zk00000ytu")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "loyw3v28-zk00000ytu" })
	})

	it("falls back to a timestamp-random id when the crypto global is undefined", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: undefined,
		})
		vi.spyOn(Date, "now").mockReturnValue(1700000000000)
		vi.spyOn(Math, "random").mockReturnValue(0.987654321)
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// 1700000000000.toString(36) === "loyw3v28" and (0.987654321).toString(36) ===
		// "0.zk00000ytu", so the deterministic fallback id drops the "0." prefix.
		expect(wrapper.getViewStateId()).toBe("loyw3v28-zk00000ytu")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "loyw3v28-zk00000ytu" })
	})

	it("falls back to a timestamp-random id when the crypto object lacks randomUUID", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { "": 1 },
		})
		vi.spyOn(Date, "now").mockReturnValue(1700000000000)
		vi.spyOn(Math, "random").mockReturnValue(0.987654321)
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// A truthy crypto global without a randomUUID member must still take the
		// deterministic fallback: 1700000000000.toString(36) === "loyw3v28" and
		// (0.987654321).toString(36) === "0.zk00000ytu", so the id drops the "0." prefix.
		expect(wrapper.getViewStateId()).toBe("loyw3v28-zk00000ytu")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "loyw3v28-zk00000ytu" })
	})

	it("falls back to a timestamp-random id when crypto.randomUUID is inherited but not callable", () => {
		// "randomUUID" in crypto is also true for an inherited property, so a presence check
		// alone would call a value that is not a function and throw before any id is minted.
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: Object.create({ randomUUID: "not-a-function" }),
		})
		vi.spyOn(Date, "now").mockReturnValue(1700000000000)
		vi.spyOn(Math, "random").mockReturnValue(0.987654321)
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// Same deterministic fallback id as the sibling cases: 1700000000000.toString(36) ===
		// "loyw3v28" and (0.987654321).toString(36) drops its "0." prefix.
		expect(wrapper.getViewStateId()).toBe("loyw3v28-zk00000ytu")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "loyw3v28-zk00000ytu" })
	})
	it("creates a new viewStateId when the stored state parses to JSON null", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "after-null-view") },
		})
		const storage = createMockStorage({ vscodeState: "null" })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("after-null-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "after-null-view" })
	})

	it("replaces an empty persisted viewStateId with a freshly created one", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "refilled-view") },
		})
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "" }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("refilled-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "refilled-view" })
	})

	it("replaces a non-object persisted state with a freshly created viewStateId", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "replaced-string-view") },
		})
		// A persisted JSON string is truthy but not an object: the guard must keep it out of
		// the fresh state, so the persisted record contains only the new viewStateId.
		const storage = createMockStorage({ vscodeState: JSON.stringify("stale-string-state") })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("replaced-string-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toEqual({ viewStateId: "replaced-string-view" })
	})

	it("returns the normalized id when the persisted id needs the extension-side cleanup", () => {
		const randomUUID = vi.fn(() => "should-not-be-generated")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		// ClineProvider.setViewStateId trims and rewrites unsafe characters, so the
		// webview must report the same normalized id instead of the raw stored value.
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "  side 1  " }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("side_1")
		expect(wrapper.getViewStateId()).toBe("side_1")
		expect(randomUUID).not.toHaveBeenCalled()
	})

	it("generates a fresh id when the persisted id is whitespace-only", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "ws-refilled-view") },
		})
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "   " }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("ws-refilled-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toEqual({ viewStateId: "ws-refilled-view" })
	})

	it("generates a fresh id when the persisted id is the __proto__ string", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "proto-refused-view") },
		})
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "__proto__" }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("proto-refused-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toEqual({ viewStateId: "proto-refused-view" })
	})

	it("generates a fresh id when the persisted id exceeds the extension length bound", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "long-refilled-view") },
		})
		// ClineProvider.setViewStateId refuses an id longer than MAX_VIEW_STATE_ID_LENGTH. Without
		// the same bound here this view would keep claiming a 65-character id the extension refuses
		// on every launch, and its pre-launch entry would stay stranded under the temporary id.
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "a".repeat(65) }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("long-refilled-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toEqual({ viewStateId: "long-refilled-view" })
	})

	it("reuses a persisted id of exactly the extension length bound", () => {
		const randomUUID = vi.fn(() => "should-not-be-generated")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		// The bound is inclusive: the host refuses ids longer than 64 characters, so a 64-character
		// stored id is still this view id and must be reused rather than regenerated and re-keyed.
		const storage = createMockStorage({ vscodeState: JSON.stringify({ viewStateId: "b".repeat(64) }) })
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("b".repeat(64))
		expect(randomUUID).not.toHaveBeenCalled()
	})

	it("keeps one generated id when a write fails while stale persisted state stays readable", () => {
		const randomUUID = vi.fn().mockReturnValueOnce("gen-one").mockReturnValueOnce("gen-two")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		// Storage still serves a stale persisted state (e.g. pre-identity webview state
		// without a viewStateId) while setItem throws: without the write-failure flag,
		// every getViewStateId call would re-read the stale JSON and generate a fresh id.
		const storage: MockStorage = {
			getItem: vi.fn(() => JSON.stringify({ mode: "architect" })),
			setItem: vi.fn(() => {
				throw new Error("write denied")
			}),
			removeItem: vi.fn(),
			clear: vi.fn(),
		}
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		const first = wrapper.getViewStateId()
		const second = wrapper.getViewStateId()

		expect(first).toBe("gen-one")
		expect(second).toBe("gen-one") // no flap: the in-memory state stays authoritative
		expect(wrapper.getState()).toEqual({ mode: "architect", viewStateId: "gen-one" })
		expect(randomUUID).toHaveBeenCalledTimes(1)
	})

	it("falls back to in-memory state when the persisted vscodeState JSON is malformed", () => {
		// A half-written value is not a state: a read must fall back to the in-memory state
		// instead of throwing out of getViewStateId, and once a write fails the stale JSON must
		// stay out of the way rather than becoming authoritative again.
		const storage = createMockStorage({ vscodeState: '{"viewStateId": "half-writt' })
		storage.setItem = vi.fn(() => {
			throw new Error("storage quota exceeded")
		})
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getState()).toBeUndefined()
		wrapper.setState({ viewStateId: "in-memory-view" })
		expect(wrapper.getState()).toEqual({ viewStateId: "in-memory-view" })
		expect(wrapper.getViewStateId()).toBe("in-memory-view")
		// Only the first read reaches storage: after the failed write the in-memory state is
		// authoritative, so the malformed value is never parsed again.
		expect(storage.getItem).toHaveBeenCalledTimes(1)
	})
	it("keeps the in-memory viewStateId when setItem is unavailable while reads still work", () => {
		const randomUUID = vi.fn().mockReturnValueOnce("no-setitem-view").mockReturnValueOnce("flapped-view")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		const backing: Record<string, string> = { vscodeState: JSON.stringify({ mode: "architect" }) }
		const storage = {
			getItem: vi.fn((key: string) => backing[key] ?? null),
			removeItem: vi.fn(),
			clear: vi.fn(),
		}
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		expect(wrapper.getViewStateId()).toBe("no-setitem-view")
		// The persisted JSON never gained the id: the in-memory state stays authoritative
		// instead of re-reading the stale JSON on every call.
		expect(wrapper.getViewStateId()).toBe("no-setitem-view")
		expect(wrapper.getState()).toEqual({ mode: "architect", viewStateId: "no-setitem-view" })
		expect(randomUUID).toHaveBeenCalledTimes(1)
	})

	it("treats persisted storage as authoritative again once a write recovers", () => {
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID: vi.fn(() => "recovered-view") },
		})
		const backing: Record<string, string> = { vscodeState: JSON.stringify({ mode: "architect" }) }
		let writesFail = true
		const storage: MockStorage = {
			getItem: vi.fn((key: string) => backing[key] ?? null),
			setItem: vi.fn((key: string, value: string) => {
				if (writesFail) {
					throw new Error("write denied")
				}
				backing[key] = value
			}),
			removeItem: vi.fn(),
			clear: vi.fn(),
		}
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// The first generation cannot be persisted: the in-memory state is authoritative.
		expect(wrapper.getViewStateId()).toBe("recovered-view")
		expect(wrapper.getState()).toEqual({ mode: "architect", viewStateId: "recovered-view" })

		// A later write succeeds: the flag clears and the persisted JSON is
		// authoritative again for reads.
		writesFail = false
		wrapper.setState({ mode: "code", viewStateId: "recovered-view" })
		expect(backing.vscodeState).toBe(JSON.stringify({ mode: "code", viewStateId: "recovered-view" }))
		// An external writer refreshes the persisted record: a recovered wrapper must see
		// it (flag cleared); a still-flagged wrapper would keep the in-memory copy.
		backing.vscodeState = JSON.stringify({ mode: "code", viewStateId: "recovered-view", external: true })
		expect(wrapper.getState()).toEqual({ mode: "code", viewStateId: "recovered-view", external: true })
	})
	it("reports no state when a successful read finds the key removed", () => {
		const randomUUID = vi.fn().mockReturnValueOnce("reclaim-view").mockReturnValueOnce("fresh-view")
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: { randomUUID },
		})
		const storage = createMockStorage()
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: storage,
		})
		const wrapper = new VSCodeAPIWrapper()

		// The write lands, so the persisted record - not the in-memory copy - is what later reads serve.
		expect(wrapper.getViewStateId()).toBe("reclaim-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "reclaim-view" })

		// Browser storage is cleared outside the wrapper (another tab, a storage reset): the next read
		// succeeds and finds no key. Serving the in-memory copy there would keep this wrapper claiming
		// an id whose durable record is gone, and it would only notice after a reload - by which time
		// it mints a different id for the same view.
		storage.removeItem("vscodeState")
		expect(wrapper.getState()).toBeUndefined()
		expect(wrapper.getViewStateId()).toBe("fresh-view")
		expect(JSON.parse(storage.getItem("vscodeState")!)).toMatchObject({ viewStateId: "fresh-view" })
	})

	it("restores the original global property descriptors after stubbing them", () => {
		expect(Object.getOwnPropertyDescriptor(globalThis, "crypto")).toEqual(cryptoDescriptor)
		expect(Object.getOwnPropertyDescriptor(globalThis, "localStorage")).toEqual(localStorageDescriptor)
	})
})
