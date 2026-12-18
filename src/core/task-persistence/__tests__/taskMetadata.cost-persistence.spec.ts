import type { ClineMessage } from "@roo-code/types"

import { taskMetadata } from "../taskMetadata"

vi.mock("get-folder-size", () => ({ default: { loose: vi.fn().mockResolvedValue(0) } }))
vi.mock("../../../utils/storage", () => ({ getTaskDirectoryPath: vi.fn().mockResolvedValue("/metadata-test") }))

// Issue #841: restoring a checkpoint rewinds the message history and records
// the rewound requests' cost in an api_req_deleted say
// (src/core/checkpoints/index.ts). The task's total cost must keep counting
// that record instead of silently dropping it.
describe("taskMetadata cost persistence across checkpoint restore", () => {
	it("keeps the carried-forward cost in the task's total", async () => {
		// Post-restore history: only the kept request's api_req_started remains,
		// the rewound request's cost survives solely in the api_req_deleted record.
		const messages: ClineMessage[] = [
			{ ts: 0, type: "say", say: "text", text: "Task" },
			{ ts: 1, type: "say", say: "api_req_started", text: '{"tokensIn":100,"tokensOut":20,"cost":0.5}' },
			{ ts: 3, type: "say", say: "api_req_deleted", text: '{"tokensIn":200,"tokensOut":100,"cost":0.38}' },
		]

		const { tokenUsage } = await taskMetadata({
			messages,
			taskId: "cost-persistence",
			taskNumber: 1,
			globalStoragePath: "/storage",
			workspace: "/workspace",
		})

		expect(tokenUsage.totalCost).toBeCloseTo(0.88)
	})

	it("carries only the cost, not the rewound request's token counts", async () => {
		const messages: ClineMessage[] = [
			{ ts: 0, type: "say", say: "text", text: "Task" },
			{ ts: 1, type: "say", say: "api_req_started", text: '{"tokensIn":100,"tokensOut":20,"cost":0.5}' },
			{ ts: 3, type: "say", say: "api_req_deleted", text: '{"tokensIn":200,"tokensOut":100,"cost":0.38}' },
		]

		const { tokenUsage } = await taskMetadata({
			messages,
			taskId: "cost-only-persistence",
			taskNumber: 1,
			globalStoragePath: "/storage",
			workspace: "/workspace",
		})

		// The rewound request's tokens leave the conversation with its messages;
		// only the money it cost stays in the accumulator.
		expect(tokenUsage).toMatchObject({
			totalTokensIn: 100,
			totalTokensOut: 20,
			totalCost: 0.88,
			contextTokens: 120,
		})
	})
})
