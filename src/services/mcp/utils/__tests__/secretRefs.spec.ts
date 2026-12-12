import { describe, it, expect } from "vitest"

import {
	MissingSecretError,
	extractSecretNames,
	hasSecretRefs,
	resolveSecretRefsInEnv,
	InvalidSecretError,
} from "../secretRefs"

const SERVER_NAME = "tavily"
const SECRET_V1 = "S3cr3t-Value-One"
const SECRET_V2 = "S3cr3t-Value-Two"
const getSecret = async (name: string): Promise<string | undefined> => {
	const store: Record<string, string> = { TAVILY_API_KEY: SECRET_V1, OTHER_KEY: SECRET_V2 }
	return store[name]
}

describe("extractSecretNames", () => {
	it("finds the name in a whole-value reference", () => {
		expect(extractSecretNames("${secret:TAVILY_API_KEY}")).toStrictEqual(["TAVILY_API_KEY"])
	})

	it("finds names in embedded references", () => {
		expect(extractSecretNames("pre-${secret:A_KEY}-mid-${secret:B_KEY}-post")).toStrictEqual(["A_KEY", "B_KEY"])
	})

	it("returns an empty list for values without references", () => {
		expect(extractSecretNames("plain-value")).toStrictEqual([])
		expect(extractSecretNames("${env:TAVILY_API_KEY}")).toStrictEqual([])
	})
})

describe("hasSecretRefs", () => {
	it.each([
		["${secret:TAVILY_API_KEY}", true],
		["pre-${secret:TAVILY_API_KEY}-post", true],
		["plain-value", false],
		["${env:TAVILY_API_KEY}", false],
		["", false],
	])("hasSecretRefs(%j) is %j", (value, expected) => {
		expect(hasSecretRefs(value)).toBe(expected)
	})
})

describe("resolveSecretRefsInEnv", () => {
	it("resolves a whole-value secret reference to the stored value", async () => {
		const env = { TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" }

		const resolved = await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })

		expect(resolved).toStrictEqual({ TAVILY_API_KEY: SECRET_V1 })
	})

	it("resolves embedded references and keeps the surrounding text", async () => {
		const env = { GREETING: "pre-${secret:TAVILY_API_KEY}-post" }

		const resolved = await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })

		expect(resolved).toStrictEqual({ GREETING: `pre-${SECRET_V1}-post` })
	})

	it("resolves two references in one value and keeps literals untouched", async () => {
		const env = {
			MIXED: "a-${secret:TAVILY_API_KEY}-b-${secret:OTHER_KEY}-c",
			LITERAL: "plain-value",
			ENV_REF: "${env:PATH}",
		}

		const resolved = await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })

		expect(resolved).toStrictEqual({
			MIXED: `a-${SECRET_V1}-b-${SECRET_V2}-c`,
			LITERAL: "plain-value",
			ENV_REF: "${env:PATH}",
		})
	})

	it("does not mutate the input env object", async () => {
		const env = { TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" }

		await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })

		expect(env).toStrictEqual({ TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" })
	})

	it("a resolved secret value is never re-resolved", async () => {
		// The stored value itself contains a reference-shaped text.
		const nestedGet = async () => "${secret:TAVILY_API_KEY}"
		const env = { TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" }

		const resolved = await resolveSecretRefsInEnv(env, nestedGet, { serverName: SERVER_NAME })

		expect(resolved).toStrictEqual({ TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" })
	})
})

describe("resolveSecretRefsInEnv missing references", () => {
	it("fails with a clear error that names the server and the reference", async () => {
		const env = { TAVILY_API_KEY: "${secret:TAVILY_API_KEY}" }

		const run = resolveSecretRefsInEnv(env, async () => undefined, { serverName: SERVER_NAME })

		await expect(run).rejects.toThrow(MissingSecretError)
		await expect(run).rejects.toThrow(/TAVILY_API_KEY/)
		await expect(run).rejects.toThrow(/tavily/)
	})

	it("fails on a missing reference inside an embedded value", async () => {
		const env = { GREETING: "pre-${secret:TAVILY_API_KEY}-post" }

		const run = resolveSecretRefsInEnv(env, async () => undefined, { serverName: SERVER_NAME })

		await expect(run).rejects.toThrow(MissingSecretError)
	})

	it("the error text carries no secret value", async () => {
		const env = {
			TAVILY_API_KEY: "${secret:TAVILY_API_KEY}",
			OTHER_KEY: "${secret:MISSING_ONE}",
		}

		try {
			await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })
			expect.unreachable("resolver must throw on a missing reference")
		} catch (error) {
			expect(error).toBeInstanceOf(MissingSecretError)
			const text = `${(error as Error).message}`
			expect(text).not.toContain(SECRET_V1)
			expect(text).not.toContain(SECRET_V2)
			expect(text).toContain("MISSING_ONE")
		}
	})
})

describe("resolveSecretRefsInEnv rejects values with NUL characters", () => {
	it("rejects a stored secret that contains a NUL character and carries no value in the message", async () => {
		const secretWithNul = `bad\0value-${SECRET_V1}`
		const env = { KEY: "${secret:BAD_KEY}" }
		const getWithNul = async () => secretWithNul

		try {
			await resolveSecretRefsInEnv(env, getWithNul, { serverName: SERVER_NAME })
			expect.unreachable("resolver must throw on a value with a NUL character")
		} catch (error) {
			expect(error).toBeInstanceOf(InvalidSecretError)
			const text = `${(error as Error).message}`
			expect(text).toContain("BAD_KEY")
			expect(text).toContain(SERVER_NAME)
			expect(text).not.toContain(secretWithNul)
			expect(text).not.toContain(SECRET_V1)
			expect(text).not.toContain("\0")
		}
	})

	it("rejects a NUL that sits inside an embedded reference and keeps the name in the message", async () => {
		const env = { KEY: "pre-${secret:BAD_KEY}-post" }
		const getWithNul = async () => `x\0y`

		await expect(resolveSecretRefsInEnv(env, getWithNul, { serverName: SERVER_NAME })).rejects.toThrow(
			InvalidSecretError,
		)
		await expect(resolveSecretRefsInEnv(env, getWithNul, { serverName: SERVER_NAME })).rejects.toThrow(/BAD_KEY/)
	})
})

describe("secret reference domain property", () => {
	// Property from the spec invariant sentences: for every env value shape,
	// the resolver either spawns a fully resolved env or fails with a value-
	// free error. No output ever carries a value it did not resolve itself.
	const valueShapes = [
		["plain-value", [] as string[]],
		["${secret:TAVILY_API_KEY}", ["TAVILY_API_KEY"]],
		["pre-${secret:TAVILY_API_KEY}-post", ["TAVILY_API_KEY"]],
		["a-${secret:TAVILY_API_KEY}-b-${secret:OTHER_KEY}", ["TAVILY_API_KEY", "OTHER_KEY"]],
		["${env:TAVILY_API_KEY}", []],
		["${secret:MISSING_ONE}", ["MISSING_ONE"]],
	] as const

	it.each(valueShapes)("value %j resolves or fails cleanly", async (value, names) => {
		const env = { KEY: value }
		const missing = names.filter((n) => n === "MISSING_ONE")

		if (missing.length > 0) {
			await expect(resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })).rejects.toThrow(
				MissingSecretError,
			)
			return
		}

		const resolved = await resolveSecretRefsInEnv(env, getSecret, { serverName: SERVER_NAME })
		const out = resolved.KEY

		// No reference text survives when every name is stored...
		if (names.length > 0) {
			expect(out).not.toContain("${secret:")
			// ...and the value only appears where a reference asked for it.
			if (value.includes("secret:TAVILY_API_KEY")) {
				expect(out).toContain(SECRET_V1)
			}
		} else {
			expect(out).toBe(value)
		}
	})
})
