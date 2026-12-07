import { act, fireEvent, render, screen } from "@/utils/test-utils"
import { BedrockModelsMessageType, type OrganizationAllowList, type ProviderSettings } from "@roo-code/types"
import { vscode } from "@/utils/vscode"
import {
	BedrockCatalogRefresh,
	isBedrockCatalogAllowed,
	useBedrockCatalog,
	useBedrockCatalogGroups,
} from "../BedrockCatalog"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

// Uses the catalog as ApiOptions does, and lists the groups that ApiOptions gives to the model picker.
function BedrockCatalog({
	apiConfiguration,
	organizationAllowList,
}: {
	apiConfiguration: ProviderSettings
	organizationAllowList?: OrganizationAllowList
}) {
	const catalog = useBedrockCatalog(apiConfiguration)
	const groups = useBedrockCatalogGroups(catalog, apiConfiguration.awsRegion, organizationAllowList)
	return (
		<>
			<BedrockCatalogRefresh catalog={catalog} />
			{groups.map(({ heading, options }) => (
				<section key={heading} aria-label={heading}>
					{options.map(({ value, label }) => (
						<p key={value}>{label}</p>
					))}
				</section>
			))}
		</>
	)
}

const groupList = () =>
	screen.queryAllByRole("region").map((group) => [group.getAttribute("aria-label"), group.textContent])

beforeEach(() => vi.clearAllMocks())

it.each([{}, { awsRegion: "eu-west-3", awsUseApiKey: true }])(
	"does not request discovery for unavailable authentication or region: %j",
	(apiConfiguration) => {
		render(<BedrockCatalog apiConfiguration={apiConfiguration} />)
		expect(screen.getByRole("button")).toBeDisabled()
		fireEvent.click(screen.getByRole("button"))
		expect(vscode.postMessage).not.toHaveBeenCalled()
	},
)

it.each([
	["an empty list", { bedrockModels: [] }],
	["no model list", {}],
])("disables refresh while loading and reports an empty result for %s", (_name, result) => {
	const { unmount } = render(<BedrockCatalog apiConfiguration={{ awsRegion: "eu-west-3" }} />)
	fireEvent.click(screen.getByRole("button"))
	const request = vi.mocked(vscode.postMessage).mock.calls[0][0]
	expect(screen.getByRole("button")).toBeDisabled()
	expect(screen.getByRole("button")).toHaveTextContent("settings:providers.awsCatalogLoading")
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).toHaveBeenCalledTimes(1)
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: BedrockModelsMessageType.bedrockModels, requestId: request.requestId, ...result },
			}),
		),
	)
	expect(screen.getByRole("button")).toBeEnabled()
	expect(groupList()).toEqual([])
	expect(screen.getByRole("status")).toHaveTextContent("settings:providers.awsCatalogEmpty")
	expect(screen.queryByRole("alert")).not.toBeInTheDocument()
	unmount()
	expect(vscode.postMessage).toHaveBeenCalledTimes(1)
})

it.each([undefined, "", "  "])("disables incomplete profile discovery (%j)", (awsProfile) => {
	render(
		<BedrockCatalog
			apiConfiguration={{
				awsRegion: "eu-west-3",
				awsUseProfile: true,
				awsProfile,
				awsAccessKey: "retained-key",
				awsSecretKey: "retained-secret",
			}}
		/>,
	)
	expect(screen.getByRole("button")).toBeDisabled()
	fireEvent.click(screen.getByRole("button"))
	expect(vscode.postMessage).not.toHaveBeenCalled()
})

it.each([true, false])("sends only credentials for the selected mode (profile=%s)", (awsUseProfile) => {
	render(
		<BedrockCatalog
			apiConfiguration={{
				awsRegion: "eu-west-3",
				awsUseProfile,
				awsProfile: "work",
				awsAccessKey: "key",
				awsSecretKey: "secret",
				awsSessionToken: "session",
			}}
		/>,
	)
	fireEvent.click(screen.getByRole("button"))
	expect(vi.mocked(vscode.postMessage).mock.calls[0][0].apiConfiguration).toEqual({
		awsRegion: "eu-west-3",
		awsUseProfile,
		...(awsUseProfile
			? { awsProfile: "work" }
			: { awsAccessKey: "key", awsSecretKey: "secret", awsSessionToken: "session" }),
	})
})

const profileConfig: ProviderSettings = { awsRegion: "eu-west-3", awsUseProfile: true, awsProfile: "work" }
const credentialsConfig: ProviderSettings = {
	awsRegion: "eu-west-3",
	awsAccessKey: "key",
	awsSecretKey: "secret",
	awsSessionToken: "session",
}

it.each([
	{ config: profileConfig, change: { awsRegion: "us-east-1" } },
	{ config: profileConfig, change: { awsProfile: "other" } },
	{ config: credentialsConfig, change: { awsAccessKey: "rotated-key" } },
	{ config: credentialsConfig, change: { awsSecretKey: "rotated-secret" } },
	{ config: credentialsConfig, change: { awsSessionToken: "rotated-session" } },
])("ignores stale catalog replies after connection settings change: $change", ({ config, change }) => {
	const reply = (requestId: string | undefined, arn: string) =>
		act(() =>
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: BedrockModelsMessageType.bedrockModels,
						requestId,
						bedrockModels: [{ arn, name: arn, kind: "global" }],
					},
				}),
			),
		)
	const { rerender } = render(<BedrockCatalog apiConfiguration={config} />)
	fireEvent.click(screen.getByRole("button"))
	const first = vi.mocked(vscode.postMessage).mock.calls[0][0]
	expect(first.apiConfiguration).toEqual(expect.objectContaining(config))
	rerender(<BedrockCatalog apiConfiguration={{ ...config, ...change }} />)
	expect(screen.getByRole("button")).toBeEnabled()
	// The second request is pending, so only the requestId comparison rejects the old reply.
	fireEvent.click(screen.getByRole("button"))
	const second = vi.mocked(vscode.postMessage).mock.calls[1][0]
	reply(first.requestId, "old")
	expect(screen.getByRole("button")).toBeDisabled()
	expect(groupList()).toEqual([])
	reply(second.requestId, "new")
	expect(groupList()).toEqual([["settings:providers.awsCatalogKinds.global", "new"]])
	expect(vscode.postMessage).toHaveBeenCalledTimes(2)
})

it("shows discovery failures and allows retry without claiming availability", () => {
	render(<BedrockCatalog apiConfiguration={{ awsRegion: "eu-west-3" }} />)
	fireEvent.click(screen.getByRole("button"))
	const request = vi.mocked(vscode.postMessage).mock.calls[0][0]
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: BedrockModelsMessageType.bedrockModels, requestId: request.requestId, error: "denied" },
			}),
		),
	)
	expect(screen.getByRole("alert")).toBeInTheDocument()
	expect(screen.getByRole("button")).toBeEnabled()
	expect(groupList()).toEqual([])
})

it("groups the models by where AWS processes them", () => {
	render(<BedrockCatalog apiConfiguration={{ awsRegion: "eu-west-3" }} />)
	fireEvent.click(screen.getByRole("button"))
	const request = vi.mocked(vscode.postMessage).mock.calls[0][0]
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: BedrockModelsMessageType.bedrockModels,
					requestId: request.requestId,
					bedrockModels: [
						{ arn: "app", name: "Team profile", kind: "application" },
						{ arn: "world", name: "Global model", kind: "global" },
						{ arn: "here", name: "Regional model", kind: "regional" },
						{ arn: "eu", name: "EU model", kind: "geographic" },
					],
				},
			}),
		),
	)
	expect(screen.getByRole("status")).toHaveTextContent("settings:providers.awsCatalogLoaded")
	expect(groupList()).toEqual([
		["settings:providers.awsCatalogKinds.regional", "Regional model"],
		["settings:providers.awsCatalogKinds.geographic", "EU model"],
		["settings:providers.awsCatalogKinds.global", "Global model"],
		["settings:providers.awsCatalogKinds.application", "Team profile"],
	])
})

it.each<[OrganizationAllowList | undefined, boolean]>([
	[undefined, true],
	[{ allowAll: true, providers: {} }, true],
	[{ allowAll: false, providers: { bedrock: { allowAll: true } } }, true],
	[{ allowAll: false, providers: { bedrock: { allowAll: false, models: ["amazon.nova-pro-v1:0"] } } }, false],
	[{ allowAll: false, providers: {} }, false],
])("allows the catalog only when all Bedrock models are allowed: %j", (organizationAllowList, allowed) => {
	expect(isBedrockCatalogAllowed(organizationAllowList)).toBe(allowed)
})

it("hides loaded models when the organization no longer allows the catalog", () => {
	const config = { awsRegion: "eu-west-3" }
	const { rerender } = render(<BedrockCatalog apiConfiguration={config} />)
	fireEvent.click(screen.getByRole("button"))
	const request = vi.mocked(vscode.postMessage).mock.calls[0][0]
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: BedrockModelsMessageType.bedrockModels,
					requestId: request.requestId,
					bedrockModels: [{ arn: "eu", name: "EU model", kind: "geographic" }],
				},
			}),
		),
	)
	expect(groupList()).toHaveLength(1)
	rerender(<BedrockCatalog apiConfiguration={config} organizationAllowList={{ allowAll: false, providers: {} }} />)
	expect(groupList()).toEqual([])
})
