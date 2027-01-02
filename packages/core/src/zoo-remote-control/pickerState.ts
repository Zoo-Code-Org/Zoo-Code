import { providerIdentifiers, zooGatewayDefaultModelId, type ProviderSettings } from "@roo-code/types"

/** The server refuses a whole presence update when one field is over its limit. */
const LIMITS = { modes: 100, slug: 64, name: 120, description: 500 }

type Mode = { slug: string; name: string; description?: string }

/** The mode and model choices the chat box shows, within the server's limits. */
export function projectPickerState(
	mode: string,
	modes: Mode[],
	{ apiProvider, zooGatewayModelId }: Pick<ProviderSettings, "apiProvider" | "zooGatewayModelId">,
) {
	const fits = (slug: string) => slug.length <= LIMITS.slug
	return {
		mode: fits(mode) ? mode : undefined,
		modes: modes
			.filter(({ slug }) => fits(slug))
			.slice(0, LIMITS.modes)
			.map(({ slug, name, description }) => ({
				slug,
				name: name.slice(0, LIMITS.name),
				...(description ? { description: description.slice(0, LIMITS.description) } : {}),
			})),
		// The open task can run on another provider. An unset or empty model means the default one.
		modelId:
			apiProvider === providerIdentifiers.zooGateway ? zooGatewayModelId || zooGatewayDefaultModelId : undefined,
	}
}
