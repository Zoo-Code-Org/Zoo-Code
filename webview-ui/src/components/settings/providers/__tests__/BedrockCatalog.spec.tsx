import userEvent from "@testing-library/user-event"

import { act, fireEvent, render, screen } from "@/utils/test-utils"
import {
	BedrockModelsMessageType,
	type BedrockCatalogEntry,
	type OrganizationAllowList,
	type ProviderSettings,
} from "@roo-code/types"
import { vscode } from "@/utils/vscode"
import { BedrockArnPicker, isBedrockCatalogAllowed } from "../BedrockCatalog"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

Element.prototype.scrollIntoView = vi.fn()

const onSelect = vi.fn()
const picker = (apiConfiguration: ProviderSettings) => (
	<BedrockArnPicker apiConfiguration={apiConfiguration} onSelect={onSelect}>
		<input aria-label="ARN" />
	</BedrockArnPicker>
)
const listButton = () => screen.getByTestId("bedrock-arn-list-button")
let user: ReturnType<typeof userEvent.setup>
const toggleList = () => user.click(listButton())
const requests = () => vi.mocked(vscode.postMessage).mock.calls.map(([message]) => message)
const reply = (requestId: string | undefined, result: { bedrockModels?: BedrockCatalogEntry[]; error?: string }) =>
	act(() =>
		window.dispatchEvent(
			new MessageEvent("message", {
				data: { type: BedrockModelsMessageType.bedrockModels, requestId, ...result },
			}),
		),
	)
const groupList = () =>
	screen
		.queryAllByRole("group")
		.map((group) => [
			document.getElementById(group.getAttribute("aria-labelledby") ?? "")?.textContent,
			group.textContent,
		])

beforeEach(() => {
	vi.clearAllMocks()
	user = userEvent.setup()
})

it.each<ProviderSettings>([
	{},
	{ awsRegion: "eu-west-3", awsUseApiKey: true },
	{ awsRegion: "eu-west-3", awsUseProfile: true },
	{ awsRegion: "eu-west-3", awsUseProfile: true, awsProfile: "  " },
])("does not request the list without a region and IAM credentials or a profile: %j", async (apiConfiguration) => {
	render(picker(apiConfiguration))
	await toggleList()
	expect(vscode.postMessage).not.toHaveBeenCalled()
	expect(screen.getByText("settings:providers.awsCatalogDescription")).toBeInTheDocument()
})

it.each([
	["an empty list", { bedrockModels: [] }],
	["no model list", {}],
])("loads the list once, when it first opens, and reports %s", async (_name, result) => {
	render(picker({ awsRegion: "eu-west-3" }))
	expect(vscode.postMessage).not.toHaveBeenCalled()
	await toggleList()
	expect(screen.getByRole("status")).toHaveTextContent("settings:providers.awsCatalogLoading")
	await toggleList()
	await toggleList()
	expect(requests()).toHaveLength(1)
	reply(requests()[0].requestId, result)
	expect(screen.getByRole("status")).toHaveTextContent("settings:providers.awsCatalogEmpty")
	expect(groupList()).toEqual([])
	await toggleList()
	await toggleList()
	expect(requests()).toHaveLength(1)
})

it.each([true, false])("sends only credentials for the selected mode (profile=%s)", async (awsUseProfile) => {
	render(
		picker({
			awsRegion: "eu-west-3",
			awsUseProfile,
			awsProfile: "work",
			awsAccessKey: "key",
			awsSecretKey: "secret",
			awsSessionToken: "session",
		}),
	)
	await toggleList()
	expect(requests()[0].apiConfiguration).toEqual({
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
])("ignores stale replies after connection settings change: $change", async ({ config, change }) => {
	const { rerender } = render(picker(config))
	await toggleList()
	await toggleList()
	rerender(picker({ ...config, ...change }))
	// The second request is pending, so only the requestId comparison rejects the old reply.
	await toggleList()
	const [first, second] = requests()
	expect(first.apiConfiguration).toEqual(expect.objectContaining(config))
	expect(second.apiConfiguration).toEqual(expect.objectContaining(change))
	reply(first.requestId, { bedrockModels: [{ arn: "old", name: "old", kind: "global" }] })
	expect(screen.getByText("settings:providers.awsCatalogLoading")).toBeInTheDocument()
	expect(groupList()).toEqual([])
	reply(second.requestId, { bedrockModels: [{ arn: "new", name: "new", kind: "global" }] })
	expect(groupList()).toEqual([["settings:providers.awsCatalogKinds.global", "new"]])
	expect(requests()).toHaveLength(2)
})

it("closes the list when connection settings change, and loads it again for the new settings", async () => {
	const { rerender } = render(picker({ awsRegion: "eu-west-3" }))
	await toggleList()
	reply(requests()[0].requestId, { bedrockModels: accountModels })
	expect(screen.getByRole("dialog")).toBeInTheDocument()
	rerender(picker({ awsRegion: "eu-west-3", awsCustomArn: accountModels[0].arn }))
	expect(screen.getByRole("dialog")).toBeInTheDocument()
	rerender(picker({ awsRegion: "eu-central-1" }))
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
	await toggleList()
	expect(requests()).toHaveLength(2)
	expect(requests()[1].apiConfiguration).toEqual(expect.objectContaining({ awsRegion: "eu-central-1" }))
})

it("shows a failure and tries again when the list opens again", async () => {
	render(picker({ awsRegion: "eu-west-3" }))
	await toggleList()
	reply(requests()[0].requestId, { error: "denied" })
	expect(screen.getByRole("alert")).toHaveTextContent("settings:providers.awsCatalogError")
	expect(groupList()).toEqual([])
	await toggleList()
	await toggleList()
	expect(requests()).toHaveLength(2)
	expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

const arnPrefix = "arn:aws:bedrock:eu-west-3:123456789012"
const accountModels: BedrockCatalogEntry[] = [
	{ arn: `${arnPrefix}:application-inference-profile/team1234`, name: "Team profile", kind: "application" },
	{ arn: `${arnPrefix}:inference-profile/global.anthropic.claude-x`, name: "Global model", kind: "global" },
	{
		arn: "arn:aws:bedrock:eu-west-3::foundation-model/mistral.small-2402-v1:0",
		name: "Regional model",
		kind: "regional",
	},
	{ arn: `${arnPrefix}:inference-profile/eu.anthropic.claude-x`, name: "EU model", kind: "geographic" },
]

it("groups the ARNs by where AWS processes them and returns the selected ARN", async () => {
	render(picker({ awsRegion: "eu-west-3" }))
	await toggleList()
	reply(requests()[0].requestId, { bedrockModels: accountModels })
	expect(screen.getByRole("dialog", { name: "settings:providers.awsCatalogOpen" })).toBeInTheDocument()
	expect(groupList()).toEqual([
		["settings:providers.awsCatalogKinds.regional", "Regional model"],
		["settings:providers.awsCatalogKinds.geographic", "EU model"],
		["settings:providers.awsCatalogKinds.global", "Global model"],
		["settings:providers.awsCatalogKinds.application", "Team profile"],
	])
	await user.click(screen.getByRole("option", { name: "EU model" }))
	expect(onSelect).toHaveBeenCalledWith(`${arnPrefix}:inference-profile/eu.anthropic.claude-x`)
	expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
})

it("shows the destination regions under each profile that has them", async () => {
	render(picker({ awsRegion: "eu-west-3" }))
	await toggleList()
	reply(requests()[0].requestId, {
		bedrockModels: [
			{ ...accountModels[3], regions: ["eu-central-1", "eu-west-3"] },
			accountModels[2],
			{ ...accountModels[0], regions: [] },
		],
	})
	expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
		"Regional model",
		"EU modeleu-central-1, eu-west-3",
		"Team profile",
	])
})

it.each([
	// The region and the account ID are in every ARN, so they must not match every entry.
	["eu", ["EU model"]],
	[" eu ", ["EU model"]],
	["   ", ["Regional model", "EU model", "Global model", "Team profile"]],
	["eu-west-3", []],
	["123456789012", []],
	["mistral.small", ["Regional model"]],
	// A model ID can end with a colon and a version.
	["small-2402-v1:0", ["Regional model"]],
	["team1234", ["Team profile"]],
])("searches by name and by the last part of the ARN: %s", async (search, expected) => {
	render(picker({ awsRegion: "eu-west-3" }))
	await toggleList()
	reply(requests()[0].requestId, { bedrockModels: accountModels })
	// JSDOM does not move focus into the cmdk search input inside the Radix popover, so user-event cannot type there.
	fireEvent.change(screen.getByRole("combobox"), { target: { value: search } })
	expect(screen.queryAllByRole("option").map((option) => option.textContent)).toEqual(expected)
})

it("marks and highlights the ARN that is already in the field", async () => {
	const current = accountModels[1].arn
	render(picker({ awsRegion: "eu-west-3", awsCustomArn: `${current} ` }))
	await toggleList()
	reply(requests()[0].requestId, { bedrockModels: accountModels })
	const options = screen.getAllByRole("option")
	const names = (predicate: (option: HTMLElement) => boolean) =>
		options.filter(predicate).map((option) => option.textContent)
	expect(names((option) => !option.querySelector("svg")?.classList.contains("opacity-0"))).toEqual(["Global model"])
	expect(names((option) => option.getAttribute("aria-checked") === "true")).toEqual(["Global model"])
	expect(names((option) => option.getAttribute("aria-selected") === "true")).toEqual(["Global model"])
})

it.each<[OrganizationAllowList | undefined, boolean]>([
	[undefined, true],
	[{ allowAll: true, providers: {} }, true],
	[{ allowAll: false, providers: { bedrock: { allowAll: true } } }, true],
	[{ allowAll: false, providers: { bedrock: { allowAll: false, models: ["amazon.nova-pro-v1:0"] } } }, false],
	[{ allowAll: false, providers: {} }, false],
])("allows the list only when all Bedrock models are allowed: %j", (organizationAllowList, allowed) => {
	expect(isBedrockCatalogAllowed(organizationAllowList)).toBe(allowed)
})
