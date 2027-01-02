import { providerIdentifiers, zooGatewayDefaultModelId } from "@roo-code/types"

import { projectPickerState } from "../pickerState.js"

const gateway = { apiProvider: providerIdentifiers.zooGateway }

describe("projectPickerState", () => {
	it.each([
		[{ ...gateway, zooGatewayModelId: "chosen" }, "chosen"],
		[gateway, zooGatewayDefaultModelId],
		[{ ...gateway, zooGatewayModelId: "" }, zooGatewayDefaultModelId],
		[{ apiProvider: providerIdentifiers.openrouter, zooGatewayModelId: "left over" }, undefined],
	])("names the model that %j uses", (configuration, modelId) => {
		expect(projectPickerState("code", [], configuration).modelId).toBe(modelId)
	})

	it("keeps modes within the server's limits", () => {
		const modes = Array.from({ length: 101 }, (_, i) => ({ slug: `m${i}`, name: "n" }))
		expect(projectPickerState("code", modes, gateway).modes).toEqual(modes.slice(0, 100))

		const long = [
			{ slug: "s".repeat(65), name: "dropped" },
			{ slug: "s".repeat(64), name: "n".repeat(121), description: "d".repeat(501) },
			{ slug: "plain", name: "Plain", description: "" },
		]
		expect(projectPickerState("s".repeat(65), long, gateway)).toMatchObject({
			mode: undefined,
			modes: [
				{ slug: "s".repeat(64), name: "n".repeat(120), description: "d".repeat(500) },
				{ slug: "plain", name: "Plain" },
			],
		})
	})
})
