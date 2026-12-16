// npx vitest run api/providers/__tests__/request-deadlines.spec.ts

// Capture undici constructions: the deadline factory must hand each
// OpenAI-compatible client the bundled undici fetch plus a dispatcher
// whose idle deadlines (headers/body) equal the configured request
// budget (issue #1407, PR 2690 review round 2026-12-16). The dispatcher
// route follows the proxy that would handle the request without an
// explicit dispatcher. Proxy cases stub the networkProxy oracles.

const agentConstructor = vitest.fn()
const proxyAgentConstructor = vitest.fn()
const envProxyAgentConstructor = vitest.fn()
const { mockUndiciFetch } = vitest.hoisted(() => ({ mockUndiciFetch: vitest.fn() }))

vitest.mock("undici", () => ({
	Agent: vitest.fn().mockImplementation(function (options: Record<string, number>) {
		agentConstructor(options)
		return { __mockAgent: true }
	}),
	ProxyAgent: vitest.fn().mockImplementation(function (options: Record<string, unknown>) {
		proxyAgentConstructor(options)
		return { __mockProxyAgent: true }
	}),
	EnvHttpProxyAgent: vitest.fn().mockImplementation(function (options: Record<string, unknown>) {
		envProxyAgentConstructor(options)
		return { __mockEnvProxyAgent: true }
	}),
	fetch: mockUndiciFetch,
}))

vitest.mock("../../../utils/networkProxy", () => ({
	isProxyEnabled: vitest.fn(),
	getProxyConfig: vitest.fn(),
	getSystemProxyUrl: vitest.fn(),
}))

import { getProxyConfig, getSystemProxyUrl, isProxyEnabled } from "../../../utils/networkProxy"
import { createIdleDeadlineDispatcher, createRequestDeadlineFetchOptions } from "../utils/request-deadlines"
import { clearAllMocks } from "../../../test-utils/reset"

function lastOptions(mock: ReturnType<typeof vitest.fn>): Record<string, unknown> | null {
	const call = mock.mock.calls.at(-1)
	return (call?.[0] ?? null) as Record<string, unknown> | null
}

describe("createRequestDeadlineFetchOptions", () => {
	const savedEnv = { ...process.env }

	beforeEach(() => {
		clearAllMocks()
		for (const key of Object.keys(process.env)) {
			if (/^(https?|no)_proxy$/i.test(key)) delete process.env[key]
		}
		vitest.mocked(isProxyEnabled).mockReturnValue(false)
		vitest.mocked(getSystemProxyUrl).mockReturnValue(undefined)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: false,
			serverUrl: "http://127.0.0.1:8888",
			tlsInsecure: false,
			isDebugMode: false,
		})
	})

	afterAll(() => {
		for (const key of Object.keys(process.env)) {
			if (/^(https?|no)_proxy$/i.test(key)) delete process.env[key]
		}
		Object.assign(process.env, savedEnv)
	})

	it("wires the bundled fetch and a dispatcher at the request budget", () => {
		const result = createRequestDeadlineFetchOptions(123000)

		expect(result).toStrictEqual({ fetch: mockUndiciFetch, fetchOptions: { dispatcher: { __mockAgent: true } } })
		expect(agentConstructor).toHaveBeenCalledTimes(1)
		expect(lastOptions(agentConstructor)).toStrictEqual({ headersTimeout: 123000, bodyTimeout: 123000 })
		expect(proxyAgentConstructor).not.toHaveBeenCalled()
		expect(envProxyAgentConstructor).not.toHaveBeenCalled()
	})

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		"wires no dispatcher for a non-positive or non-finite budget (%s)",
		(budget) => {
			expect(createRequestDeadlineFetchOptions(budget)).toStrictEqual({})
			expect(createIdleDeadlineDispatcher(budget)).toBeUndefined()
			expect(agentConstructor).not.toHaveBeenCalled()
			expect(proxyAgentConstructor).not.toHaveBeenCalled()
			expect(envProxyAgentConstructor).not.toHaveBeenCalled()
		},
	)

	it("wires a proxied deadline dispatcher while the debug proxy is active", () => {
		vitest.mocked(isProxyEnabled).mockReturnValue(true)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: true,
			serverUrl: "http://127.0.0.1:9999",
			tlsInsecure: false,
			isDebugMode: true,
		})

		const result = createRequestDeadlineFetchOptions(123000)

		expect(result).toStrictEqual({
			fetch: mockUndiciFetch,
			fetchOptions: { dispatcher: { __mockProxyAgent: true } },
		})
		expect(proxyAgentConstructor).toHaveBeenCalledTimes(1)
		expect(lastOptions(proxyAgentConstructor)).toStrictEqual({
			uri: "http://127.0.0.1:9999",
			headersTimeout: 123000,
			bodyTimeout: 123000,
		})
		expect(agentConstructor).not.toHaveBeenCalled()
		expect(envProxyAgentConstructor).not.toHaveBeenCalled()
	})

	it("wires an env proxy dispatcher when an environment proxy is set", () => {
		vitest.mocked(getSystemProxyUrl).mockReturnValue("http://proxy.corp:3128")
		process.env.HTTPS_PROXY = "http://proxy.corp:3128"
		process.env.NO_PROXY = "example.com"

		const result = createRequestDeadlineFetchOptions(123000)

		expect(result).toStrictEqual({
			fetch: mockUndiciFetch,
			fetchOptions: { dispatcher: { __mockEnvProxyAgent: true } },
		})
		expect(envProxyAgentConstructor).toHaveBeenCalledTimes(1)
		expect(lastOptions(envProxyAgentConstructor)).toStrictEqual({
			httpProxy: undefined,
			httpsProxy: "http://proxy.corp:3128",
			noProxy: "example.com",
			headersTimeout: 123000,
			bodyTimeout: 123000,
		})
		expect(agentConstructor).not.toHaveBeenCalled()
		expect(proxyAgentConstructor).not.toHaveBeenCalled()
	})

	it("wires a system proxy dispatcher when only the http.proxy setting resolves a proxy", () => {
		vitest.mocked(getSystemProxyUrl).mockReturnValue("http://proxy.corp:8080")

		const result = createRequestDeadlineFetchOptions(123000, "https://api.example.com/v1")

		expect(vitest.mocked(getSystemProxyUrl)).toHaveBeenCalledWith("https://api.example.com/v1")
		expect(result).toStrictEqual({
			fetch: mockUndiciFetch,
			fetchOptions: { dispatcher: { __mockProxyAgent: true } },
		})
		expect(proxyAgentConstructor).toHaveBeenCalledTimes(1)
		expect(lastOptions(proxyAgentConstructor)).toStrictEqual({
			uri: "http://proxy.corp:8080",
			headersTimeout: 123000,
			bodyTimeout: 123000,
		})
		expect(agentConstructor).not.toHaveBeenCalled()
		expect(envProxyAgentConstructor).not.toHaveBeenCalled()
	})

	it("wires a direct dispatcher when NO_PROXY excludes the origin", () => {
		// getSystemProxyUrl returns undefined for a NO_PROXY host. The
		// direct Agent keeps the deadline and connects without a proxy.
		vitest.mocked(getSystemProxyUrl).mockReturnValue(undefined)
		process.env.HTTP_PROXY = "http://proxy.corp:3128"
		process.env.NO_PROXY = "example.com"

		const result = createRequestDeadlineFetchOptions(123000, "https://api.example.com/v1")

		expect(result).toStrictEqual({ fetch: mockUndiciFetch, fetchOptions: { dispatcher: { __mockAgent: true } } })
		expect(agentConstructor).toHaveBeenCalledTimes(1)
		expect(proxyAgentConstructor).not.toHaveBeenCalled()
		expect(envProxyAgentConstructor).not.toHaveBeenCalled()
	})
})
