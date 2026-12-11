// npx vitest run api/providers/__tests__/error-handler-azure-deployment.spec.ts
import { azureDeployment404Message } from "../utils/error-handler"

/**
 * Property grid over the modeled input domain of AzureDeployment404Message.tla:
 * endpoint class x numeric status. The message names the deployment and the
 * endpoint exactly when the source is Azure OpenAI AND the status is 404.
 * Every other combination keeps the original body.
 */
const MSG = "404 Resource not found"
const DEPLOYMENT = "my-deployment"
const ENDPOINT = "https://myres.openai.azure.com"

interface GridCase {
	name: string
	isAzureOpenAi: boolean
	status?: number
	deployment?: string
	namesDeployment: boolean
}

const grid: GridCase[] = [
	{ name: "azure host + 404", isAzureOpenAi: true, status: 404, namesDeployment: true },
	{ name: "azure flag + 404", isAzureOpenAi: true, status: 404, namesDeployment: true },
	{ name: "azure host + 401", isAzureOpenAi: true, status: 401, namesDeployment: false },
	{ name: "azure host + 429", isAzureOpenAi: true, status: 429, namesDeployment: false },
	{ name: "azure host + 500", isAzureOpenAi: true, status: 500, namesDeployment: false },
	{ name: "azure host + no numeric status", isAzureOpenAi: true, status: undefined, namesDeployment: false },
	{ name: "plain endpoint + 404", isAzureOpenAi: false, status: 404, namesDeployment: false },
	{ name: "azure ai inference class + 404", isAzureOpenAi: false, status: 404, namesDeployment: false },
	{
		name: "azure host + 404 + empty deployment",
		isAzureOpenAi: true,
		status: 404,
		deployment: "",
		namesDeployment: false,
	},
]

describe("azureDeployment404Message", () => {
	it.each(grid)("classifies $name", ({ isAzureOpenAi, status, deployment, namesDeployment }) => {
		const out = azureDeployment404Message(MSG, {
			isAzureOpenAi,
			status,
			deployment: deployment ?? DEPLOYMENT,
			endpoint: ENDPOINT,
		})

		if (namesDeployment) {
			expect(out).toContain(`could not find deployment "${DEPLOYMENT}"`)
			expect(out).toContain(ENDPOINT)
			expect(out).toContain("Azure AI Foundry")
			expect(out).toContain(MSG)
			// Nothing is lost: the original body stays intact inside the message.
			expect(out.endsWith(MSG)).toBe(true)
		} else {
			expect(out).toStrictEqual(MSG)
		}
	})

	// Endpoint URLs that pass settings validation can carry credentials; the
	// displayed endpoint must keep host and path but never echo them (PR 2870
	// review thread 4813886824).
	const secretCases = [
		{
			name: "query credentials",
			endpoint: "https://gateway.example/openai/v1/?token=SECRET",
			sanitized: "https://gateway.example/openai/v1/",
			secret: "token=SECRET",
		},
		{
			name: "userinfo credentials",
			endpoint: "https://user:pass@gateway.example/openai/v1",
			sanitized: "https://gateway.example/openai/v1",
			secret: "user:pass",
		},
		{
			name: "a fragment",
			endpoint: "https://gateway.example/openai/v1#frag",
			sanitized: "https://gateway.example/openai/v1",
			secret: "#frag",
		},
	]

	it.each(secretCases)(
		"redacts $name from the displayed endpoint on an Azure 404",
		({ endpoint, sanitized, secret }) => {
			const out = azureDeployment404Message(MSG, {
				isAzureOpenAi: true,
				status: 404,
				deployment: DEPLOYMENT,
				endpoint,
			})

			expect(out).toContain(`could not find deployment "${DEPLOYMENT}"`)
			expect(out).toContain(sanitized)
			expect(out).not.toContain(secret)
			expect(out).toContain("Azure AI Foundry")
			expect(out.endsWith(MSG)).toBe(true)
		},
	)

	it("keeps the generic body for a secret-bearing endpoint on a non-404 status", () => {
		const out = azureDeployment404Message(MSG, {
			isAzureOpenAi: true,
			status: 429,
			deployment: DEPLOYMENT,
			endpoint: "https://gateway.example/openai/v1/?token=SECRET",
		})

		expect(out).toStrictEqual(MSG)
	})

	// Input that does not parse as a URL cannot be sanitized; the sanitizer
	// hands it back unchanged instead of dropping the endpoint from the fix.
	it("keeps an endpoint that is not a URL verbatim on an Azure 404", () => {
		const out = azureDeployment404Message(MSG, {
			isAzureOpenAi: true,
			status: 404,
			deployment: DEPLOYMENT,
			endpoint: "not a url",
		})

		expect(out).toContain(`could not find deployment "${DEPLOYMENT}"`)
		expect(out).toContain("at not a url.")
		expect(out).toContain("Azure AI Foundry")
		expect(out.endsWith(MSG)).toBe(true)
	})
})
