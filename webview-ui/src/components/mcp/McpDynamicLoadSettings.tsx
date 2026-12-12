import {
	globalSettingsSchema,
	MAX_ATTACHED_DURING_ROLLING,
	MCP_DYNAMIC_LOAD_KEYS,
	resolveMcpDynamicLoadSettings,
	type ExtensionState,
	type McpDynamicLoadKey,
} from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Input } from "@src/components/ui"

export type { McpDynamicLoadKey }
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
	const resolved = resolveMcpDynamicLoadSettings(values)

	return (
		<div className="mt-5 flex flex-col gap-3" data-testid="mcp-dynamic-load-settings">
			<div>
				<h4 className="m-0 font-medium">{t("mcp:dynamicLoad.title")}</h4>
				<p className="mt-1 mb-0 text-sm text-vscode-descriptionForeground">
					{t("mcp:dynamicLoad.description")}
				</p>
			</div>
			{MCP_DYNAMIC_LOAD_KEYS.map((key) => {
				const name = key.slice("mcp.dynamicLoad.".length)
				const inputId = `mcp-dynamic-load-${name}`
				const helpId = `${inputId}-help`
				return (
					<div key={key}>
						<div className="flex items-center justify-between gap-4">
							<label htmlFor={inputId}>{t(`mcp:dynamicLoad.${name}.label`)}</label>
							<Input
								id={inputId}
								aria-describedby={helpId}
								type="number"
								min={globalSettingsSchema.shape[key].unwrap().minValue ?? undefined}
								step={1}
								className="w-24 rounded px-2 py-1 text-right"
								value={resolved[key]}
								onChange={(e) => {
									const value = parseMcpDynamicLoadInput(key, e.target.value)
									if (value !== undefined) setValue(key, value)
								}}
								onClick={(e) => e.currentTarget.select()}
								data-testid={inputId}
							/>
						</div>
						<p id={helpId} className="mt-1 mb-0 text-sm text-vscode-descriptionForeground">
							{t(`mcp:dynamicLoad.${name}.description`, { cap: MAX_ATTACHED_DURING_ROLLING })}
						</p>
					</div>
				)
			})}
		</div>
	)
}
