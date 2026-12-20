import {
	providerIdentifiers,
	zooPassDefaultModelId,
	zooPassDefaultModelInfo,
	resolveZooPassModelId,
} from "@roo-code/types"

import { type ApiHandlerOptions } from "../../shared/api"
import { ZooGatewayHandler, type ZooService } from "./zoo-gateway"

export const ZOO_PASS_SERVICE: ZooService = {
	providerId: providerIdentifiers.zooPass,
	name: "Zoo Pass",
	apiPath: "/api/zoo-pass/v1",
	modelId: (options) => options.zooPassModelId,
	defaultModelId: zooPassDefaultModelId,
	defaultModelInfo: zooPassDefaultModelInfo,
}

// Zoo Gateway's sign-in and request path, pointed at the Zoo Pass endpoint, which lists and
// serves only the models included in the subscriber's pass.
export class ZooPassHandler extends ZooGatewayHandler {
	protected override resolveCatalogModelId(id: string): string {
		return resolveZooPassModelId(Object.keys(this.models), id)
	}

	constructor(options: ApiHandlerOptions) {
		super({ ...options, openAiHeaders: undefined }, ZOO_PASS_SERVICE)
	}
}
