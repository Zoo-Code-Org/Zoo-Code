import { expect, test } from "../../../../../playwright/coverage-fixture"
import { getCapturedVscodeMessages } from "../../../../../playwright/vscode-messages"
import { BedrockModelsMessageType } from "@roo-code/types"

for (const global of [false, true]) {
	test(`shows Bedrock routing scope and effective ID (global=${global})`, async ({ mount, page }) => {
		await mount("bedrock-routing", { global })
		await expect(page.locator("[data-playwright-mounted]")).toHaveScreenshot(
			`bedrock-routing-${global ? "global" : "geo"}.png`,
		)
	})
}

test("lists the ARNs of the AWS account under the custom ARN field", async ({ mount, page }) => {
	await page.setViewportSize({ width: 520, height: 1400 })
	await mount("bedrock-routing", { customArn: true })
	await page.getByRole("button", { name: "Choose an ARN from your AWS account" }).click()
	const request = (await getCapturedVscodeMessages(page)).find(
		(message) => message.type === BedrockModelsMessageType.requestBedrockModels,
	)
	await page.evaluate((data) => window.dispatchEvent(new MessageEvent("message", { data })), {
		type: BedrockModelsMessageType.bedrockModels,
		requestId: request?.requestId,
		bedrockModels: [
			{ arn: "regional", name: "Example model", kind: "regional" },
			{
				arn: "eu",
				name: "EU Example model",
				kind: "geographic",
				regions: ["eu-central-1", "eu-north-1", "eu-west-1", "eu-west-3"],
			},
			{ arn: "global", name: "Global Example model", kind: "global" },
		],
	})
	await expect(page.getByRole("dialog")).toHaveScreenshot("bedrock-arn-list.png")
})
