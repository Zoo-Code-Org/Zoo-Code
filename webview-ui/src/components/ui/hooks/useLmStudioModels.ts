import { useQuery } from "@tanstack/react-query"

import { type ModelRecord, type ExtensionMessage, LmStudioModelsMessageType } from "@roo-code/types"

import { vscode } from "@src/utils/vscode"

let nextLmStudioRequestId = 0
let currentLmStudioRequestId: number | undefined

// The id of the most recently issued LM Studio models preview request.
// Saved-URL queries mint ids from the same shared counter but never
// update this value, so their replies are never mistaken for the current
// preview's. Replies carrying any other id belong to superseded requests.
export const getCurrentLmStudioRequestId = () => currentLmStudioRequestId

export const requestLmStudioModels = (baseUrl?: string) => {
	// Stamp the request identity and record it as current in the same
	// synchronous step as the post itself, so overlapping replies can be
	// attributed to their request.
	const requestId = ++nextLmStudioRequestId
	currentLmStudioRequestId = requestId

	return vscode.postMessage({
		type: LmStudioModelsMessageType.requestLmStudioModels,
		values: { ...(typeof baseUrl === "string" ? { baseUrl } : {}), requestId },
	})
}

export const getLmStudioModels = async (baseUrl?: string) =>
	new Promise<ModelRecord>((resolve, reject) => {
		// Mint the query's own identity from the shared counter without
		// touching preview currency: the id can never collide with a
		// preview id, the picker keeps gating on the latest preview
		// request, and only the reply carrying this id may settle it.
		const requestId = ++nextLmStudioRequestId

		const cleanup = () => {
			window.removeEventListener("message", handler)
		}

		const timeout = setTimeout(() => {
			cleanup()
			reject(new Error("LM Studio models request timed out"))
		}, 10000)

		const handler = (event: MessageEvent) => {
			const message: ExtensionMessage = event.data

			// Resolve only the reply that carries this query's own id;
			// replies to preview requests or superseded queries are ignored.
			if (message.type === LmStudioModelsMessageType.lmStudioModels && message.lmStudioRequestId === requestId) {
				clearTimeout(timeout)
				cleanup()

				if (message.lmStudioModels) {
					resolve(message.lmStudioModels)
				} else {
					reject(new Error("No LMStudio models in response"))
				}
			}
		}

		window.addEventListener("message", handler)
		vscode.postMessage({
			type: LmStudioModelsMessageType.requestLmStudioModels,
			values: { ...(typeof baseUrl === "string" ? { baseUrl } : {}), requestId },
		})
	})

export const useLmStudioModels = (modelId?: string) =>
	useQuery({
		queryKey: ["lmStudioModels"],
		queryFn: () => (modelId ? getLmStudioModels() : {}),
	})
