import { describe, it, expect, vi, beforeEach } from "vitest"
import * as fs from "fs/promises"
import * as path from "path"
import * as vscode from "vscode"

vi.mock("fs/promises", () => ({
	readFile: vi.fn(),
}))

const vscodeDebugState = vi.hoisted(() => ({
	activeDebugSession: undefined as
		{ id: string; name: string; type: string; customRequest?: ReturnType<typeof vi.fn> } | undefined,
	breakpoints: [] as unknown[],
	addBreakpoints: vi.fn() as ReturnType<typeof vi.fn> | undefined,
	removeBreakpoints: vi.fn() as ReturnType<typeof vi.fn> | undefined,
	startDebugging: vi.fn(),
	stopDebugging: vi.fn(),
}))

vi.mock("vscode", () => {
	class MockPosition {
		constructor(
			public line: number,
			public character: number,
		) {}
	}
	class MockRange {
		constructor(
			public start: MockPosition,
			public end: MockPosition,
		) {}
	}
	class MockLocation {
		constructor(
			public uri: { fsPath: string },
			public range: MockRange,
		) {}
	}
	class MockSourceBreakpoint {
		constructor(
			public location: MockLocation,
			public enabled = true,
			public condition?: string,
		) {}
	}
	return {
		Uri: {
			file: vi.fn((fsPath: string) => ({ fsPath })),
		},
		Position: MockPosition,
		Range: MockRange,
		Location: MockLocation,
		SourceBreakpoint: MockSourceBreakpoint,
		workspace: {
			workspaceFolders: [{ uri: { fsPath: "/workspace" }, name: "workspace", index: 0 }],
		},
		debug: vscodeDebugState,
	}
})

import { debugSessionTool } from "../DebugSessionTool"
import type { Task } from "../../task/Task"
import type { ToolUse } from "../../../shared/tools"
import type { ToolCallbacks } from "../BaseTool"

function makeBlock(nativeArgs: NonNullable<ToolUse<"debug_session">["nativeArgs"]>): ToolUse<"debug_session"> {
	return {
		type: "tool_use",
		name: "debug_session",
		params: { action: nativeArgs.action },
		partial: false,
		nativeArgs,
	}
}

describe("DebugSessionTool", () => {
	let mockTask: {
		cwd: string
		didToolFailInCurrentTurn: boolean
		consecutiveMistakeCount: number
		recordToolError: ReturnType<typeof vi.fn>
		say: ReturnType<typeof vi.fn>
		sayAndCreateMissingParamError: ReturnType<typeof vi.fn>
	}
	let mockCallbacks: ToolCallbacks & {
		askApproval: ReturnType<typeof vi.fn<ToolCallbacks["askApproval"]>>
		handleError: ReturnType<typeof vi.fn<ToolCallbacks["handleError"]>>
		pushToolResult: ReturnType<typeof vi.fn<ToolCallbacks["pushToolResult"]>>
	}

	const runAction = (nativeArgs: NonNullable<ToolUse<"debug_session">["nativeArgs"]>) =>
		debugSessionTool.handle(mockTask as unknown as Task, makeBlock(nativeArgs), mockCallbacks)

	beforeEach(() => {
		vi.clearAllMocks()
		vscodeDebugState.activeDebugSession = undefined
		vscodeDebugState.breakpoints = []
		vscodeDebugState.addBreakpoints = vi.fn()
		vscodeDebugState.removeBreakpoints = vi.fn()
		vscodeDebugState.startDebugging = vi.fn().mockResolvedValue(true)
		vscodeDebugState.stopDebugging = vi.fn().mockResolvedValue(undefined)
		vi.mocked(fs.readFile).mockRejectedValue(new Error("ENOENT"))

		mockTask = {
			cwd: "/workspace",
			didToolFailInCurrentTurn: false,
			consecutiveMistakeCount: 0,
			recordToolError: vi.fn(),
			say: vi.fn().mockResolvedValue(undefined),
			sayAndCreateMissingParamError: vi.fn().mockResolvedValue("missing param"),
		}

		mockCallbacks = {
			askApproval: vi.fn<ToolCallbacks["askApproval"]>().mockResolvedValue(true),
			handleError: vi.fn<ToolCallbacks["handleError"]>().mockResolvedValue(undefined),
			pushToolResult: vi.fn<ToolCallbacks["pushToolResult"]>(),
			toolCallId: "tc-debug-1",
		}
	})

	it("reports active session, breakpoints, and JSONC launch.json configurations for status", async () => {
		vscodeDebugState.activeDebugSession = { id: "s1", name: "API Server", type: "node" }
		vscodeDebugState.breakpoints = [
			new vscode.SourceBreakpoint(
				new vscode.Location(
					vscode.Uri.file("/workspace/src/server.ts"),
					new vscode.Range(new vscode.Position(9, 0), new vscode.Position(9, 0)),
				),
				true,
				"port === 3000",
			),
		]
		vi.mocked(fs.readFile).mockResolvedValue(
			`{\n  // launch configs\n  "configurations": [\n    { "name": "Launch API", "type": "node", },\n  ]\n}`,
		)

		await runAction({ action: "status" })

		expect(mockCallbacks.askApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, false)
		const output = mockCallbacks.pushToolResult.mock.calls[0][0] as string
		expect(output).toContain("Active session: API Server (type: node, id: s1)")
		expect(output).toContain("src/server.ts:10 [if: port === 3000]")
		expect(output).toContain("Launch API (node)")
	})

	it("fetches DAP call stack and frame variables cleanly", async () => {
		const customRequest = vi
			.fn()
			.mockResolvedValueOnce({ threads: [{ id: 7, name: "main" }] })
			.mockResolvedValueOnce({
				stackFrames: [
					{ id: 101, name: "handleRequest", line: 42, source: { path: "/workspace/src/index.ts" } },
				],
			})
			.mockResolvedValueOnce({ threads: [{ id: 7, name: "main" }] })
			.mockResolvedValueOnce({
				stackFrames: [
					{ id: 101, name: "handleRequest", line: 42, source: { path: "/workspace/src/index.ts" } },
				],
			})
			.mockResolvedValueOnce({ scopes: [{ name: "Locals", variablesReference: 55, expensive: false }] })
			.mockResolvedValueOnce({ variables: [{ name: "userId", value: "42", type: "number" }] })

		vscodeDebugState.activeDebugSession = { id: "s1", name: "App", type: "node", customRequest }

		await runAction({ action: "stack_trace" })
		expect(mockCallbacks.pushToolResult.mock.calls[0][0]).toContain("handleRequest")
		expect(mockCallbacks.pushToolResult.mock.calls[0][0]).toContain("frame #101")

		await runAction({ action: "variables" })
		const varsOutput = mockCallbacks.pushToolResult.mock.calls[1][0] as string
		expect(varsOutput).toContain("[Locals]")
		expect(varsOutput).toContain("userId: number = 42")
	})

	it("requires explicit approval for evaluate and start", async () => {
		const customRequest = vi.fn().mockResolvedValue({ result: "true", type: "boolean" })
		vscodeDebugState.activeDebugSession = { id: "s1", name: "App", type: "node", customRequest }

		await runAction({ action: "evaluate", expression: "isReady()", frame_id: 10 })
		expect(mockCallbacks.askApproval).toHaveBeenCalledWith("tool", expect.any(String), undefined, true)
		expect(customRequest).toHaveBeenCalledWith("evaluate", {
			expression: "isReady()",
			frameId: 10,
			context: "repl",
		})
		expect(mockCallbacks.pushToolResult).toHaveBeenCalledWith("Evaluated `isReady()` (boolean): true")

		await runAction({ action: "start", configuration: "Launch API" })
		expect(mockCallbacks.askApproval).toHaveBeenLastCalledWith("tool", expect.any(String), undefined, true)
		expect(vscodeDebugState.startDebugging).toHaveBeenCalledWith(
			vscode.workspace.workspaceFolders?.[0],
			"Launch API",
		)
	})

	it("adds, removes, and clears breakpoints", async () => {
		const addMock = vscodeDebugState.addBreakpoints!
		const removeMock = vscodeDebugState.removeBreakpoints!

		await runAction({ action: "add_breakpoint", path: "src/app.ts", line: 12, condition: "x > 1" })
		expect(addMock).toHaveBeenCalledTimes(1)
		const addedBp = addMock.mock.calls[0][0][0]
		expect(addedBp.location.uri.fsPath).toBe(path.resolve("/workspace", "src/app.ts"))
		expect(addedBp.location.range.start.line).toBe(11)
		expect(addedBp.condition).toBe("x > 1")

		vscodeDebugState.breakpoints = [addedBp]
		await runAction({ action: "remove_breakpoint", path: "src/app.ts", line: 12 })
		expect(removeMock).toHaveBeenCalledWith([addedBp])

		await runAction({ action: "clear_breakpoints" })
		expect(removeMock).toHaveBeenCalledTimes(2)
	})

	it("fails gracefully on IDE hosts without full DAP support", async () => {
		vscodeDebugState.activeDebugSession = { id: "s1", name: "Minimal", type: "custom" }

		await runAction({ action: "stack_trace" })
		expect(mockCallbacks.pushToolResult.mock.calls[0][0]).toContain("does not support DAP customRequest")

		vscodeDebugState.addBreakpoints = undefined
		await runAction({ action: "add_breakpoint", path: "src/app.ts", line: 5 })
		expect(mockCallbacks.pushToolResult.mock.calls[1][0]).toContain("Adding source breakpoints is not supported")
	})
})
