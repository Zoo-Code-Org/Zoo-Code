import { z } from "zod"

import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"
import { zooGatewayDefaultModelId, zooGatewayDefaultModelInfo } from "./zoo-gateway.js"

export const zooPassDefaultModelId = zooGatewayDefaultModelId
export const zooPassDefaultModelInfo = zooGatewayDefaultModelInfo

export const ZOO_PASS_MODEL_ID_FIELD = "zooPassModelId"

export const zooPassProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.zooPass,
	modelIdKey: ZOO_PASS_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(ZOO_PASS_MODEL_ID_FIELD),
	getDefaultModelId: () => zooPassDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		zooSessionToken: z.string().optional(),
		[ZOO_PASS_MODEL_ID_FIELD]: z.string().optional(),
	},
})
