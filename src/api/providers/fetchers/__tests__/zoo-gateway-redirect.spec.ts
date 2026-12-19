import http from "node:http"
import { once } from "node:events"

import { getZooGatewayModels } from "../zoo-gateway"

vi.mock("../../../../services/zoo-code-auth", () => ({
	getZooCodeBaseUrl: () => process.env.ZOO_GATEWAY_TEST_BASE_URL,
	resolveZooGatewaySessionToken: () => "dummy-token",
}))

it("does not forward a session token through a model-discovery redirect", async () => {
	let redirectedRequests = 0
	const target = http.createServer((_request, response) => {
		redirectedRequests++
		response.writeHead(200).end('{"data":[]}')
	})
	const source = http.createServer((_request, response) => {
		const address = target.address()
		if (!address || typeof address === "string") throw new Error("Target server has no port")
		response.writeHead(302, { Location: `http://127.0.0.1:${address.port}/models` }).end()
	})
	try {
		target.listen(0, "127.0.0.1")
		await once(target, "listening")
		source.listen(0, "127.0.0.1")
		await once(source, "listening")
		const address = source.address()
		if (!address || typeof address === "string") throw new Error("Source server has no port")
		process.env.ZOO_GATEWAY_TEST_BASE_URL = `http://127.0.0.1:${address.port}`
		expect(await getZooGatewayModels()).toEqual({})
		expect(redirectedRequests).toBe(0)
	} finally {
		delete process.env.ZOO_GATEWAY_TEST_BASE_URL
		await Promise.all([
			new Promise<void>((resolve) => source.close(() => resolve())),
			new Promise<void>((resolve) => target.close(() => resolve())),
		])
	}
})
