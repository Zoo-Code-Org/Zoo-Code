import type { ToolName } from "@roo-code/types"

import { Task } from "../task/Task"
import type { ToolUse, HandleError, PushToolResult, AskApproval, NativeToolArgs } from "../../shared/tools"

/**
 * Callbacks passed to tool execution
 */
export interface ToolCallbacks {
	askApproval: AskApproval
	handleError: HandleError
	pushToolResult: PushToolResult
	toolCallId: string
}

/**
 * Helper type to extract the parameter type for a tool based on its name.
 * If the tool has native args defined in NativeToolArgs, use those; otherwise fall back to any.
 */
type ToolParams<TName extends ToolName> = TName extends keyof NativeToolArgs ? NativeToolArgs[TName] : any

/**
 * Abstract base class for all tools.
 *
 * Tools receive typed arguments from native tool calling via `ToolUse.nativeArgs`.
 *
 * @template TName - The specific tool name, which determines native arg types
 */
export abstract class BaseTool<TName extends ToolName> {
	/**
	 * The tool's name (must match ToolName type)
	 */
	abstract readonly name: TName

	/**
	 * Track the last seen path per call during streaming to detect when the path has stabilized.
	 * Used by hasPathStabilized() to prevent displaying truncated paths from partial-json parsing.
	 *
	 * Tool handlers are process-wide singletons, so one shared slot lets a
	 * second call (or a second task) create a false or missed stabilization
	 * for the first call (LIFE-GAP-037). State is keyed by (taskId, toolCallId).
	 * A partial block without an id carries no identity: its updates share
	 * the empty-id slot of its task, and no other call can read that slot
	 * as its own.
	 */
	protected lastSeenPartialPaths: Map<string, string | undefined> = new Map()

	/** Key of the partial slot for one call of one task (LIFE-GAP-037). */
	private partialStateKey(task: Task, block: ToolUse<TName>): string {
		return `${task.taskId}:${task.instanceId}:${block.id ?? ""}`
	}

	/** Key of the partial slot a taskless reset targets (see resetPartialState). */
	private partialStateKeyForTask(task: Task): string {
		return `${task.taskId}:${task.instanceId}:`
	}

	/**
	 * Execute the tool with typed parameters.
	 *
	 * Receives typed parameters from native tool calling via `ToolUse.nativeArgs`.
	 *
	 * @param params - Typed parameters
	 * @param task - Task instance with state and API access
	 * @param callbacks - Tool execution callbacks (approval, error handling, results)
	 */
	abstract execute(params: ToolParams<TName>, task: Task, callbacks: ToolCallbacks): Promise<void>

	/**
	 * Handle partial (streaming) tool messages.
	 *
	 * Default implementation does nothing. Tools that support streaming
	 * partial messages should override this.
	 *
	 * @param task - Task instance
	 * @param block - Partial ToolUse block
	 */
	async handlePartial(_task: Task, _block: ToolUse<TName>): Promise<void> {
		// Default: no-op for partial messages
		// Tools can override to show streaming UI updates
	}

	/**
	 * Check if a path parameter has stabilized during streaming for one call.
	 *
	 * During native tool call streaming, the partial-json library may return truncated
	 * string values when chunk boundaries fall mid-value. This method tracks the path
	 * value between consecutive handlePartial() calls of the same call and returns true
	 * only when the path has stopped changing (stabilized). Paths seen by other calls
	 * or other tasks never count for this call (LIFE-GAP-037).
	 *
	 * Usage in handlePartial():
	 * ```typescript
	 * if (!this.hasPathStabilized(task, block, block.params.path)) {
	 *     return // Path still changing, wait for it to stabilize
	 * }
	 * // Path is stable, proceed with UI updates
	 * ```
	 *
	 * @param task - Task instance that owns the call
	 * @param block - Partial ToolUse block of the call
	 * @param path - The current path value from the partial block
	 * @returns true if path has stabilized (same value seen twice for this call) and is non-empty, false otherwise
	 */
	protected hasPathStabilized(task: Task, block: ToolUse<TName>, path: string | undefined): boolean {
		const key = this.partialStateKey(task, block)
		const pathHasStabilized = this.lastSeenPartialPaths.has(key) && this.lastSeenPartialPaths.get(key) === path
		this.lastSeenPartialPaths.set(key, path)
		return pathHasStabilized && !!path
	}

	/**
	 * Reset the partial state of one call.
	 *
	 * Called at the end of execute() (both success and error paths) so a
	 * finished call leaves no state behind. Other calls keep their state.
	 *
	 * @param task - Task instance that owns the call
	 * @param toolCallId - Tool call id of the finished call
	 */
	resetPartialStateForCall(task: Task, toolCallId: string | undefined): void {
		this.lastSeenPartialPaths.delete(`${task.taskId}:${task.instanceId}:${toolCallId ?? ""}`)
	}

	/**
	 * Reset the partial state without a call.
	 *
	 * Retained for callers that hold no call identity (tests and legacy
	 * single-call paths). It clears the empty-id slot of this task only;
	 * state of identified calls stays untouched.
	 *
	 * @param task - Task instance whose unnamed slot is cleared
	 */
	resetPartialState(task?: Task): void {
		if (!task) {
			this.lastSeenPartialPaths.clear()
			return
		}
		this.lastSeenPartialPaths.delete(this.partialStateKeyForTask(task))
	}

	/**
	 * Main entry point for tool execution.
	 *
	 * Handles the complete flow:
	 * 1. Partial message handling (if partial)
	 * 2. Parameter parsing (nativeArgs only)
	 * 3. Core execution (execute)
	 *
	 * @param task - Task instance
	 * @param block - ToolUse block from assistant message
	 * @param callbacks - Tool execution callbacks. Accepts any subclass-specific
	 *   extension of ToolCallbacks (e.g. UseMcpToolCallbacks) so callers can pass
	 *   extra fields through to a matching execute() override without widening
	 *   the shared ToolCallbacks interface for every tool.
	 */
	async handle<TCallbacks extends ToolCallbacks>(
		task: Task,
		block: ToolUse<TName>,
		callbacks: TCallbacks,
	): Promise<void> {
		// Handle partial messages
		if (block.partial) {
			try {
				await this.handlePartial(task, block)
			} catch (error) {
				console.error(`Error in handlePartial:`, error)
				await callbacks.handleError(
					`handling partial ${this.name}`,
					error instanceof Error ? error : new Error(String(error)),
				)
			}
			return
		}

		// Native-only: obtain typed parameters from `nativeArgs`.
		let params: ToolParams<TName>
		try {
			if (block.nativeArgs !== undefined) {
				// Native: typed args provided by NativeToolCallParser.
				params = block.nativeArgs as ToolParams<TName>
			} else {
				// If legacy/XML markup was provided via params, surface a clear error.
				const paramsText = (() => {
					try {
						return JSON.stringify(block.params ?? {})
					} catch {
						return ""
					}
				})()
				if (paramsText.includes("<") && paramsText.includes(">")) {
					throw new Error(
						"XML tool calls are no longer supported. Use native tool calling (nativeArgs) instead.",
					)
				}
				throw new Error("Tool call is missing native arguments (nativeArgs).")
			}
		} catch (error) {
			console.error(`Error parsing parameters:`, error)
			const errorMessage = `Failed to parse ${this.name} parameters: ${error instanceof Error ? error.message : String(error)}`
			await callbacks.handleError(`parsing ${this.name} args`, new Error(errorMessage))
			// Note: handleError already emits a tool_result via formatResponse.toolError in the caller.
			// Do NOT call pushToolResult here to avoid duplicate tool_result payloads.
			return
		}

		// Execute with typed parameters
		try {
			await this.execute(params, task, callbacks)
		} finally {
			// Partial cleanup owner (LIFE-GAP-037): this call's slot dies
			// with the call on success, rejection, and error alike. A
			// sibling call in the same task keeps its own slot.
			this.resetPartialStateForCall(task, callbacks.toolCallId)
		}
	}
}
