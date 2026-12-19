import { z } from "zod"

import { providerIdentifiers } from "../provider-identifiers.js"
import { baseProviderSettingsShape, createModelIdAccessor, createProviderDefinition } from "./common.js"
import { zooGatewayDefaultModelId, zooGatewayDefaultModelInfo } from "./zoo-gateway.js"

export const zooPaaSDefaultModelId = zooGatewayDefaultModelId
export const zooPaaSDefaultModelInfo = zooGatewayDefaultModelInfo

export const ZOO_PAAS_MODEL_ID_FIELD = "zooPaaSModelId"

export const zooPaaSProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.zooPaaS,
	modelIdKey: ZOO_PAAS_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(ZOO_PAAS_MODEL_ID_FIELD),
	getDefaultModelId: () => zooPaaSDefaultModelId,
	schema: {
		...baseProviderSettingsShape,
		zooSessionToken: z.string().optional(),
		[ZOO_PAAS_MODEL_ID_FIELD]: z.string().optional(),
	},
})
