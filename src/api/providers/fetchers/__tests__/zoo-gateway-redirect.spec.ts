import http from "node:http"
import { once } from "node:events"

import nock from "nock"
import { zooGatewayDefaultModelInfo } from "@roo-code/types"

import { ZooGatewayHandler } from "../../zoo-gateway"
import { getZooGatewayModels } from "../zoo-gateway"

vi.mock("../../../../services/zoo-code-auth", () => ({
	getZooCodeBaseUrl: () => process.env.ZOO_GATEWAY_TEST_BASE_URL,
	resolveZooGatewaySessionToken: () => "dummy-token",
}))

it("does not forward a session token or prompt through a gateway redirect", async () => {
	let sourceRequests = 0
	let redirectedRequests = 0
	const target = http.createServer((_request, response) => {
		redirectedRequests++
		response.writeHead(200).end('{"data":[]}')
	})
	const source = http.createServer((request, response) => {
		sourceRequests++
		const address = target.address()
		if (!address || typeof address === "string") throw new Error("Target server has no port")
		response
			.writeHead(request.url?.endsWith("/models") ? 302 : 307, {
				Location: `http://127.0.0.1:${address.port}${request.url}`,
			})
			.end()
	})
	try {
		nock.enableNetConnect("127.0.0.1")
		target.listen(0, "127.0.0.1")
		await once(target, "listening")
		source.listen(0, "127.0.0.1")
		await once(source, "listening")
		const address = source.address()
		if (!address || typeof address === "string") throw new Error("Source server has no port")
		process.env.ZOO_GATEWAY_TEST_BASE_URL = `http://127.0.0.1:${address.port}`
		expect(await getZooGatewayModels()).toEqual({})
		expect(sourceRequests).toBe(1)
		expect(redirectedRequests).toBe(0)
		const handler = new ZooGatewayHandler({
			zooSessionToken: "dummy-token",
			zooGatewayBaseUrl: `${process.env.ZOO_GATEWAY_TEST_BASE_URL}/api/gateway/v1`,
		})
		vi.spyOn(handler, "fetchModel").mockResolvedValue({ id: "test-model", info: zooGatewayDefaultModelInfo })
		await expect(handler.completePrompt("private prompt")).rejects.toThrow()
		expect(sourceRequests).toBe(2)
		expect(redirectedRequests).toBe(0)
	} finally {
		delete process.env.ZOO_GATEWAY_TEST_BASE_URL
		nock.disableNetConnect()
		await Promise.all([
			new Promise<void>((resolve) => source.close(() => resolve())),
			new Promise<void>((resolve) => target.close(() => resolve())),
		])
	}
})
