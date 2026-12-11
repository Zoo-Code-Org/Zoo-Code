import { LLMock } from "@copilotkit/aimock"

import {
	DYNAMIC_LOAD_CALL_IDS as ids,
	DYNAMIC_LOAD_MARKERS as markers,
	DYNAMIC_LOAD_QUERY,
} from "../suite/tools/fixtures/mcp-catalog"
import { toolResultContains } from "./tool-result"

const complete = (id: string, result: string) => ({
	toolCalls: [{ name: "attempt_completion", arguments: JSON.stringify({ result }), id }],
})

// The resumed request still holds the load result, so its fixture comes before the load-result fixture.
export function addMcpDynamicLoadFixtures(mock: InstanceType<typeof LLMock>) {
	mock.addFixture({
		match: { userMessage: markers.resumed },
		response: complete(ids.resumedDone, "Listed the tickets again."),
	})
	mock.addFixture({
		match: { userMessage: markers.ungated },
		response: complete(ids.ungatedDone, "Listed the tickets without dynamic loading."),
	})
	mock.addFixture({
		match: { userMessage: markers.gated },
		response: {
			toolCalls: [{ name: "mcp_load", arguments: JSON.stringify({ query: DYNAMIC_LOAD_QUERY }), id: ids.load }],
		},
	})
	mock.addFixture({
		match: {
			predicate: (req) =>
				toolResultContains(req, ids.load, []) &&
				req.messages.filter((message) => message.role === "tool").at(-1)?.tool_call_id === ids.load,
		},
		response: complete(ids.loadDone, "Loaded the Jira search tool."),
	})
}
