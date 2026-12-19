import { type Anthropic } from "@anthropic-ai/sdk"

import { providerIdentifiers, type ModelRecord, zooPassDefaultModelId, zooPassDefaultModelInfo } from "@roo-code/types"

import {
	type ApiHandlerCreateMessageMetadata,
	type CompletePromptOptions,
	type ModelCacheScope,
	type SingleCompletionHandler,
} from "../index"
import { type ApiHandlerOptions, type GetModelsOptions } from "../../shared/api"
import { type ApiStream } from "../transform/stream"
import { getZooGatewayModels } from "./fetchers/zoo-gateway"
import { RouterProvider } from "./router-provider"

export const ZOO_PASS_INFERENCE_ENDPOINT_PLACEHOLDER = "https://inference.zoo-pass.invalid/v1"

const ZOO_PASS_NOT_CONFIGURED_ERROR =
	"Zoo Pass inference is not configured. The provider is available for setup, but it cannot send prompts yet."

export class ZooPassHandler extends RouterProvider implements SingleCompletionHandler {
	constructor(options: ApiHandlerOptions) {
		super({
			options: { ...options, openAiHeaders: undefined },
			name: providerIdentifiers.zooPass,
			baseURL: ZOO_PASS_INFERENCE_ENDPOINT_PLACEHOLDER,
			modelId: options.zooPassModelId,
			defaultModelId: zooPassDefaultModelId,
			defaultModelInfo: zooPassDefaultModelInfo,
		})
	}

	override getModelCacheScope(): ModelCacheScope {
		return { urlScoped: true, keyScoped: true, authScoped: true }
	}

	async fetchModels(options: GetModelsOptions): Promise<ModelRecord> {
		// The catalog uses Gateway's real endpoint and credentials, never the inference placeholder.
		return getZooGatewayModels({ zooSessionToken: options.apiKey ?? this.options.zooSessionToken })
	}

	override async *createMessage(
		_systemPrompt: string,
		_messages: Anthropic.Messages.MessageParam[],
		_metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		// TODO: Wire the real Zoo Pass inference endpoint here when its contract is available.
		yield await Promise.reject(new Error(ZOO_PASS_NOT_CONFIGURED_ERROR))
	}

	async completePrompt(_prompt: string, _options?: CompletePromptOptions): Promise<string> {
		// TODO: Wire the real Zoo Pass inference endpoint here when its contract is available.
		throw new Error(ZOO_PASS_NOT_CONFIGURED_ERROR)
	}
}
