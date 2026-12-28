import * as fs from "fs/promises"
import * as path from "path"
import { stdin, stdout, stderr } from "process"

import { catalogTools } from "./mcp-catalog"

type JsonRpcMessage = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: { name?: string } }

const readyFile = process.env.MCP_TEST_READY_FILE
let buffer = ""

stdin.setEncoding("utf8")
stdin.on("data", (chunk) => {
	buffer += chunk
	let newlineIndex = buffer.indexOf("\n")
	while (newlineIndex !== -1) {
		const line = buffer.slice(0, newlineIndex).trim()
		buffer = buffer.slice(newlineIndex + 1)
		if (line) handleMessage(JSON.parse(line) as JsonRpcMessage).catch((error) => stderr.write(`${error}\n`))
		newlineIndex = buffer.indexOf("\n")
	}
})

async function handleMessage(message: JsonRpcMessage) {
	if (message.id === undefined) return
	switch (message.method) {
		case "initialize":
			return send(message.id, {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: "test-catalog-server", version: "1.0.0" },
			})
		case "tools/list":
			if (readyFile) {
				await fs.mkdir(path.dirname(readyFile), { recursive: true })
				await fs.writeFile(readyFile, "ready")
			}
			return send(message.id, {
				tools: catalogTools.map(({ name, description }) => ({
					name,
					description,
					inputSchema: { type: "object", properties: {} },
				})),
			})
		case "resources/list":
			return send(message.id, { resources: [] })
		case "resources/templates/list":
			return send(message.id, { resourceTemplates: [] })
		case "tools/call":
			return send(message.id, { content: [{ type: "text", text: `called ${message.params?.name}` }] })
		default:
			return send(message.id, {})
	}
}

function send(id: string | number, result: unknown) {
	stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`)
}
