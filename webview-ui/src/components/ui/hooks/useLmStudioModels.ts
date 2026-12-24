import { useQuery } from "@tanstack/react-query"

import { type ModelRecord, type ExtensionMessage, LmStudioModelsMessageType } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

export const requestLmStudioModels = (baseUrl?: string) =>
	vscode.postMessage({
		type: LmStudioModelsMessageType.requestLmStudioModels,
		values: typeof baseUrl === "string" ? { baseUrl } : undefined,
	})

const getLmStudioModels = async () =>
	new Promise<ModelRecord>((resolve, reject) => {
		const cleanup = () => {
			window.removeEventListener("message", handler)
		}

		const timeout = setTimeout(() => {
			cleanup()
			reject(new Error("LM Studio models request timed out"))
		}, 10000)

		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data

			if (message.type === LmStudioModelsMessageType.lmStudioModels && !message.lmStudioModelsPreview) {
				clearTimeout(timeout)
				cleanup()

				if (message.lmStudioModels) {
					resolve({ ...message.lmStudioModelAliases, ...message.lmStudioModels })
				} else {
					reject(new Error("No LMStudio models in response"))
				}
			}
		}

		window.addEventListener("message", handler)
		requestLmStudioModels()
	})

export const useLmStudioModels = (modelId?: string) =>
	useQuery({
		queryKey: ["lmStudioModels", modelId],
		queryFn: () => (modelId ? getLmStudioModels() : {}),
	})
