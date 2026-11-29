import { globalSettingsSchema, resolveMcpDynamicLoadSettings, type ExtensionState } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Input, StandardTooltip } from "@src/components/ui"

const FIELDS = [
	{ key: "mcp.dynamicLoad.searchTurns", name: "searchTurns" },
	{ key: "mcp.dynamicLoad.threshold", name: "threshold" },
	{ key: "mcp.dynamicLoad.initialK", name: "initialK" },
	{ key: "mcp.dynamicLoad.searchK", name: "searchK" },
] as const

export type McpDynamicLoadKey = (typeof FIELDS)[number]["key"]
export type McpDynamicLoadValues = Pick<ExtensionState, McpDynamicLoadKey>

/** Spec: McpDynamicLoadSettings, UiAccepts. webviewMessageHandler validates with the same schema. */
export function parseMcpDynamicLoadInput(key: McpDynamicLoadKey, text: string): number | undefined {
	if (text.trim() === "") return undefined
	return globalSettingsSchema.shape[key].safeParse(Number(text)).data
}

interface McpDynamicLoadSettingsProps {
	values: McpDynamicLoadValues
	setValue: (key: McpDynamicLoadKey, value: number) => void
}

export const McpDynamicLoadSettings = ({ values, setValue }: McpDynamicLoadSettingsProps) => {
	const { t } = useAppTranslation()
	const resolved = resolveMcpDynamicLoadSettings(
		values["mcp.dynamicLoad.threshold"],
		values["mcp.dynamicLoad.initialK"],
		values["mcp.dynamicLoad.searchTurns"],
		values["mcp.dynamicLoad.searchK"],
	)

	return (
		<div className="mt-5 flex flex-col gap-3" data-testid="mcp-dynamic-load-settings">
			<div>
				<h4 className="m-0 font-medium">{t("mcp:dynamicLoad.title")}</h4>
				<p className="mt-1 mb-0 text-sm text-vscode-descriptionForeground">
					{t("mcp:dynamicLoad.description")}
				</p>
			</div>
			{FIELDS.map(({ key, name }) => (
				<label key={key} className="flex items-center justify-between gap-4">
					<span className="flex items-center gap-1">
						{t(`mcp:dynamicLoad.${name}.label`)}
						<StandardTooltip content={t(`mcp:dynamicLoad.${name}.tooltip`)}>
							<span className="codicon codicon-info text-vscode-descriptionForeground" />
						</StandardTooltip>
					</span>
					<Input
						type="number"
						min={globalSettingsSchema.shape[key].unwrap().minValue ?? undefined}
						step={1}
						className="w-24 rounded px-2 py-1 text-right"
						value={resolved[name]}
						onChange={(e) => {
							const value = parseMcpDynamicLoadInput(key, e.target.value)
							if (value !== undefined) setValue(key, value)
						}}
						onClick={(e) => e.currentTarget.select()}
						data-testid={`mcp-dynamic-load-${name}`}
					/>
				</label>
			))}
		</div>
	)
}
