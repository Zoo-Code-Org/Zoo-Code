import { detachOnAbort } from "../../api/providers/utils/abort-signal"
import { prepareApiConversationMessage } from "../task/apiConversationHistory"
import * as vscode from "vscode"
import { z } from "zod"
import { type ClineMessage, getApiProtocol, getModelId, isRetiredProvider } from "@roo-code/types"
import { disposeApiHandler } from "../../api/dispose-api-handler"
import { buildApiHandler } from "../../api"
import { calculateApiCostAnthropic, calculateApiCostOpenAI } from "../../shared/cost"
import { getModeBySlug } from "../../shared/modes"
import { Package } from "../../shared/package"
import type { subagentTools } from "../../shared/tools"
import { isPathOutsideWorkspace } from "../../utils/pathUtils"
import { addCustomInstructions } from "../prompts/sections/custom-instructions"
import { buildToolRequirements, type RequestPolicySnapshot } from "../prompts/tools/effective-tool-policy"
import type { Task } from "../task/Task"
import { isToolAllowedForMode } from "../tools/validateToolUse"
import { subagents, type SubagentWorker } from "./manager"
import { runAgent } from "./runner"
import { inspectWorkspace, operationSchema } from "./workspace"

const ids = z.array(z.string().uuid()).max(8)
export const startInput = z
	.object({ message: z.string().trim().min(1).max(16000), title: z.string().trim().max(120).nullish() })
	.strict()

export async function dispatchSubagent(
	task: Task,
	name: (typeof subagentTools)[number],
	input: unknown,
	callId: string,
	policy: RequestPolicySnapshot,
	approval?: ClineMessage,
) {
	const provider = task.providerRef.deref()
	if (!provider) throw new Error("Task closed.")
	const context = provider.contextProxy
	if (!context.getGlobalState("experiments")?.subagents || task.abort || task.abandoned)
		throw new Error("Subagents are unavailable.")
	switch (name) {
		case "stop_agent":
			return subagents.stop(z.object({ id: z.string().uuid() }).parse(input).id, task)
		case "get_agent_status": {
			const selected = z.object({ ids: ids.nullish() }).parse(input).ids
			return subagents.status(task, selected?.length ? selected : undefined)
		}
		case "wait_agent": {
			const request = z
				.object({
					ids: ids.min(1),
					mode: z.enum(["all", "any"]).nullish(),
					timeout_ms: z.number().int().min(1).max(120000).nullish(),
				})
				.parse(input)
			return subagents.wait(task, request.ids, request.mode ?? "all", request.timeout_ms ?? 30000)
		}
		case "spawn_agent": {
			const { message, title } = startInput.parse(input)
			const mode = task.taskMode
			const config = { ...task.apiConfiguration }
			const requirements = buildToolRequirements(policy.disabledTools, policy.modelInfo)
			const canRead = () =>
				context.getGlobalState("autoApprovalEnabled") === true &&
				context.getGlobalState("alwaysAllowReadOnly") === true &&
				!isPathOutsideWorkspace(task.cwd)
			const allowed = operationSchema.options.filter(
				(operation) =>
					canRead() &&
					isToolAllowedForMode(
						operation,
						mode,
						policy.customModes ?? [],
						requirements,
						undefined,
						policy.experiments,
					),
			)
			subagents.configure(true, context.getGlobalState("subagentMaxConcurrency"))
			const worker: SubagentWorker = async (signal, report, id) => {
				const state = await detachOnAbort(provider.getState({ includeTaskHistory: false }), signal)
				signal.throwIfAborted()
				const rules = await detachOnAbort(
					addCustomInstructions(
						state.customModePrompts?.[mode]?.customInstructions ??
							getModeBySlug(mode, policy.customModes)?.customInstructions ??
							"",
						state.customInstructions ?? "",
						task.cwd,
						mode,
						{
							language: state.language,
							rooIgnoreInstructions: task.rooIgnoreController?.getInstructions(),
							settings: {
								todoListEnabled: false,
								newTaskRequireTodos: false,
								enableSubfolderRules: state.enableSubfolderRules,
								useAgentRules:
									vscode.workspace.getConfiguration(Package.name).get<boolean>("useAgentRules") ??
									true,
							},
						},
					),
					signal,
				)
				signal.throwIfAborted()
				const api = buildApiHandler(config)
				try {
					const providerName = config.apiProvider
					const anthropic =
						getApiProtocol(
							providerName && !isRetiredProvider(providerName) ? providerName : undefined,
							getModelId(config),
						) === "anthropic"
					return await runAgent({
						id,
						signal,
						api,
						message,
						prepareAssistant: (message) =>
							prepareApiConversationMessage({
								message,
								api,
								apiConfiguration: config,
								apiConversationHistory: [],
							}),
						cumulativeOutput: anthropic,
						rules,
						allowed,
						canRetry: () => context.getGlobalState("autoApprovalEnabled") === true,
						retryDelayMs: Math.max(state.requestDelaySeconds ?? 5, config.rateLimitSeconds ?? 0, 1) * 1000,
						report,
						reserve: () =>
							task.autoApprovalHandler.reserveAgentRequest(
								{
									allowedMaxRequests: context.getGlobalState("allowedMaxRequests"),
									allowedMaxCost: context.getGlobalState("allowedMaxCost"),
								},
								task.combineMessages(task.clineMessages.slice(1)),
							),
						charge: (usage) => {
							const info = api.getModel().info
							const cost =
								usage.totalCost ??
								(anthropic
									? calculateApiCostAnthropic(
											info,
											usage.inputTokens,
											usage.outputTokens,
											usage.cacheWriteTokens,
											usage.cacheReadTokens,
											usage.cacheWrite1hTokens,
											usage.cacheWrite12hTokens,
										)
									: calculateApiCostOpenAI(
											info,
											usage.inputTokens,
											usage.outputTokens,
											usage.cacheWriteTokens,
											usage.cacheReadTokens,
											undefined,
											usage.cacheWrite1hTokens,
											usage.cacheWrite12hTokens,
										)
								).totalCost
							task.autoApprovalHandler.addAgentCost(cost)
						},
						inspect: async (operation, args) => {
							const current = await detachOnAbort(
								provider.getState({ includeTaskHistory: false }),
								signal,
							)
							const activeMode = task.taskMode
							if (
								!isToolAllowedForMode(
									operation,
									activeMode,
									current.customModes ?? [],
									requirements,
									undefined,
									current.experiments,
								)
							)
								throw new Error("Tool access denied.")
							return inspectWorkspace(
								task.cwd,
								operation,
								args,
								(file, root) =>
									task.taskMode === activeMode &&
									canRead() &&
									!context.getGlobalState("disabledTools")?.includes(operation) &&
									!!task.rooIgnoreController &&
									(file === root || task.rooIgnoreController.validateAccess(file, root)),
								signal,
							)
						},
					})
				} finally {
					disposeApiHandler(api)
				}
			}
			const id = subagents.spawn(task, callId, title || message, worker, approval)
			return subagents.status(task, [id])[0]
		}
	}
}
