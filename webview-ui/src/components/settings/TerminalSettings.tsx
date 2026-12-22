import { HTMLAttributes, useState, useCallback, useEffect } from "react"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { VSCodeCheckbox, VSCodeLink, VSCodeTextArea, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import { Trans } from "react-i18next"
import { buildDocLink } from "@src/utils/docLinks"
import { useEvent, useMount } from "react-use"
import { Terminal } from "lucide-react"

import {
	type ExtensionMessage,
	type TerminalOutputPreviewSize,
	DEFAULT_COLLAPSE_COMMAND_OUTPUT_BY_DEFAULT,
	DEFAULT_TERMINAL_SANDBOX_ENABLED,
} from "@roo-code/types"

import { cn } from "@/lib/utils"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, Button } from "@/components/ui"

import { SetCachedStateField } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"

type TerminalSettingsProps = HTMLAttributes<HTMLDivElement> & {
	terminalOutputPreviewSize?: TerminalOutputPreviewSize
	terminalShellIntegrationTimeout?: number
	terminalShellIntegrationDisabled?: boolean
	collapseCommandOutputByDefault?: boolean
	terminalCommandDelay?: number
	terminalPowershellCounter?: boolean
	terminalZshClearEolMark?: boolean
	terminalZshOhMy?: boolean
	terminalZshP10k?: boolean
	terminalZdotdir?: boolean
	terminalProfile?: string
	execaShellPath?: string
	terminalSandboxEnabled?: boolean
	terminalSandboxAllowNetwork?: boolean
	terminalSandboxWritablePaths?: string[]
	terminalSandboxAllowedHosts?: string[]
	onTerminalProfilePickerOpened?: () => void
	setCachedStateField: SetCachedStateField<
		| "terminalOutputPreviewSize"
		| "terminalShellIntegrationTimeout"
		| "terminalShellIntegrationDisabled"
		| "collapseCommandOutputByDefault"
		| "terminalCommandDelay"
		| "terminalPowershellCounter"
		| "terminalZshClearEolMark"
		| "terminalZshOhMy"
		| "terminalZshP10k"
		| "terminalZdotdir"
		| "terminalProfile"
		| "execaShellPath"
		| "terminalSandboxEnabled"
		| "terminalSandboxAllowNetwork"
		| "terminalSandboxWritablePaths"
		| "terminalSandboxAllowedHosts"
	>
}

// Sentinel value that maps to `undefined` (use VS Code's default shell).
// The Select component cannot accept empty-string item values.
export const DEFAULT_PROFILE_VALUE = "__zoo_code_follow_vscode_sentinel__"

export const TerminalSettings = ({
	terminalOutputPreviewSize,
	terminalShellIntegrationTimeout,
	terminalShellIntegrationDisabled,
	collapseCommandOutputByDefault,
	terminalCommandDelay,
	terminalPowershellCounter,
	terminalZshClearEolMark,
	terminalZshOhMy,
	terminalZshP10k,
	terminalZdotdir,
	terminalProfile,
	execaShellPath,
	terminalSandboxEnabled,
	terminalSandboxAllowNetwork,
	terminalSandboxWritablePaths,
	terminalSandboxAllowedHosts,
	onTerminalProfilePickerOpened,
	setCachedStateField,
	className,
	...props
}: TerminalSettingsProps) => {
	const { t } = useAppTranslation()

	const [inheritEnv, setInheritEnv] = useState<boolean>(true)
	const [profileNames, setProfileNames] = useState<string[]>([])
	const [isProfilesLoaded, setIsProfilesLoaded] = useState(false)
	const isVSCodeTerminalEnabled = terminalShellIntegrationDisabled === false

	useMount(() => {
		vscode.postMessage({ type: "getVSCodeSetting", setting: "terminal.integrated.inheritEnv" })
		// Request the terminal profile names through a dedicated, allowlisted message
		// (the extension reads the profiles and returns only sanitized names).
		vscode.postMessage({ type: "requestTerminalProfiles" })
	})

	const onMessage = useCallback((event: MessageEvent) => {
		const message: ExtensionMessage = event.data

		switch (message.type) {
			case "vsCodeSetting":
				if (message.setting === "terminal.integrated.inheritEnv") {
					setInheritEnv(message.value ?? true)
				}
				break
			case "terminalProfiles":
				setProfileNames(message.profiles ?? [])
				setIsProfilesLoaded(true)
				break
			default:
				break
		}
	}, [])

	useEvent("message", onMessage)

	useEffect(() => {
		if (isProfilesLoaded && terminalProfile && !profileNames.includes(terminalProfile)) {
			setCachedStateField("terminalProfile", undefined)
		}
	}, [isProfilesLoaded, profileNames, setCachedStateField, terminalProfile])

	return (
		<div className={cn("flex flex-col", className)} {...props}>
			<SectionHeader>{t("settings:sections.terminal")}</SectionHeader>

			<Section>
				{/* Basic Settings */}
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<div className="flex items-center gap-2 font-bold">
							<span className="codicon codicon-settings-gear" />
							<div>{t("settings:terminal.basic.label")}</div>
						</div>
					</div>
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<SearchableSetting
							settingId="terminal-output-preview-size"
							section="terminal"
							label={t("settings:terminal.outputPreviewSize.label")}>
							<label className="block font-medium mb-1">
								{t("settings:terminal.outputPreviewSize.label")}
							</label>
							<Select
								value={terminalOutputPreviewSize || "medium"}
								onValueChange={(value) =>
									setCachedStateField("terminalOutputPreviewSize", value as TerminalOutputPreviewSize)
								}>
								<SelectTrigger className="w-full" data-testid="terminal-output-preview-size-dropdown">
									<SelectValue placeholder={t("settings:common.select")} />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="small">
										{t("settings:terminal.outputPreviewSize.options.small")}
									</SelectItem>
									<SelectItem value="medium">
										{t("settings:terminal.outputPreviewSize.options.medium")}
									</SelectItem>
									<SelectItem value="large">
										{t("settings:terminal.outputPreviewSize.options.large")}
									</SelectItem>
								</SelectContent>
							</Select>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:terminal.outputPreviewSize.description")}
							</div>
						</SearchableSetting>
					</div>
				</div>

				<SearchableSetting
					settingId="terminal-collapse-command-output"
					section="terminal"
					label={t("settings:terminal.collapseCommandOutput.label")}>
					<VSCodeCheckbox
						checked={collapseCommandOutputByDefault ?? DEFAULT_COLLAPSE_COMMAND_OUTPUT_BY_DEFAULT}
						onChange={(event) =>
							setCachedStateField(
								"collapseCommandOutputByDefault",
								(event.target as HTMLInputElement).checked,
							)
						}
						data-testid="terminal-collapse-command-output-checkbox">
						<span className="font-medium">{t("settings:terminal.collapseCommandOutput.label")}</span>
					</VSCodeCheckbox>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:terminal.collapseCommandOutput.description")}
					</div>
				</SearchableSetting>

				<SearchableSetting
					settingId="terminal-sandbox-enabled"
					section="terminal"
					label={t("settings:terminal.sandboxEnabled.label")}>
					<VSCodeCheckbox
						checked={terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED}
						onChange={(event) =>
							setCachedStateField("terminalSandboxEnabled", (event.target as HTMLInputElement).checked)
						}
						data-testid="terminal-sandbox-enabled-checkbox">
						<span className="font-medium">{t("settings:terminal.sandboxEnabled.label")}</span>
					</VSCodeCheckbox>
					<div className="text-vscode-descriptionForeground text-sm mt-1">
						{t("settings:terminal.sandboxEnabled.description")}
					</div>
				</SearchableSetting>

				{(terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED) && (
					<>
						<SearchableSetting
							settingId="terminal-sandbox-allow-network"
							section="terminal"
							label={t("settings:terminal.sandboxAllowNetwork.label")}>
							<VSCodeCheckbox
								checked={terminalSandboxAllowNetwork ?? true}
								onChange={(event) =>
									setCachedStateField(
										"terminalSandboxAllowNetwork",
										(event.target as HTMLInputElement).checked,
									)
								}
								data-testid="terminal-sandbox-allow-network-checkbox">
								<span className="font-medium">{t("settings:terminal.sandboxAllowNetwork.label")}</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:terminal.sandboxAllowNetwork.description")}
							</div>
						</SearchableSetting>

						<SearchableSetting
							settingId="terminal-sandbox-writable-paths"
							section="terminal"
							label={t("settings:terminal.sandboxWritablePaths.label")}>
							<div className="font-medium mb-1">{t("settings:terminal.sandboxWritablePaths.label")}</div>
							<div className="text-vscode-descriptionForeground text-sm mt-1 mb-2">
								{t("settings:terminal.sandboxWritablePaths.description")}
							</div>
							<VSCodeTextArea
								resize="vertical"
								rows={3}
								value={(terminalSandboxWritablePaths ?? []).join("\n")}
								onInput={(event) =>
									setCachedStateField(
										"terminalSandboxWritablePaths",
										((event.currentTarget as unknown as { value?: string })?.value ?? "")
											.split("\n")
											.map((line) => line.trim())
											.filter(Boolean),
									)
								}
								placeholder={t("settings:terminal.sandboxWritablePaths.placeholder")}
								className="w-full"
								data-testid="terminal-sandbox-writable-paths-input"
							/>
						</SearchableSetting>

						<SearchableSetting
							settingId="terminal-sandbox-allowed-hosts"
							section="terminal"
							label={t("settings:terminal.sandboxAllowedHosts.label")}>
							<div className="font-medium mb-1">{t("settings:terminal.sandboxAllowedHosts.label")}</div>
							<div className="text-vscode-descriptionForeground text-sm mt-1 mb-2">
								{t("settings:terminal.sandboxAllowedHosts.description")}
							</div>
							<VSCodeTextArea
								resize="vertical"
								rows={3}
								value={(terminalSandboxAllowedHosts ?? []).join("\n")}
								onInput={(event) =>
									setCachedStateField(
										"terminalSandboxAllowedHosts",
										((event.currentTarget as unknown as { value?: string })?.value ?? "")
											.split("\n")
											.map((line) => line.trim().toLowerCase())
											.filter(Boolean),
									)
								}
								placeholder={t("settings:terminal.sandboxAllowedHosts.placeholder")}
								className="w-full"
								data-testid="terminal-sandbox-allowed-hosts-input"
							/>
						</SearchableSetting>
					</>
				)}

				{/* Advanced Settings */}
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<div className="flex items-center gap-2 font-bold">
							<span className="codicon codicon-tools" />
							<div>{t("settings:terminal.advanced.label")}</div>
						</div>
						<div className="text-vscode-descriptionForeground">
							{t("settings:terminal.advanced.description")}
						</div>
					</div>
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						{/* "Use Inline Terminal" checkbox — ALWAYS at the top */}
						<SearchableSetting
							settingId="terminal-shell-integration-disabled"
							section="terminal"
							label={t("settings:terminal.shellIntegrationDisabled.label")}>
							<VSCodeCheckbox
								checked={terminalShellIntegrationDisabled ?? true}
								onChange={(e: any) =>
									setCachedStateField("terminalShellIntegrationDisabled", e.target.checked)
								}>
								<span className="font-medium">
									{t("settings:terminal.shellIntegrationDisabled.label")}
								</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								<Trans t={t} i18nKey="settings:terminal.shellIntegrationDisabled.description">
									<VSCodeLink
										href={buildDocLink(
											"features/shell-integration#use-inline-terminal-recommended",
											"settings_terminal_shell_integration_disabled",
										)}
										style={{ display: "inline" }}>
										{" "}
									</VSCodeLink>
								</Trans>
							</div>
						</SearchableSetting>

						{/* Inline Terminal shell override — only relevant while Inline Terminal is active. */}
						{!isVSCodeTerminalEnabled && (
							<SearchableSetting
								settingId="terminal-execa-shell-path"
								section="terminal"
								label={t("settings:terminal.execaShellPath.label")}>
								<label className="block font-medium mb-1" htmlFor="terminal-execa-shell-path-input">
									{t("settings:terminal.execaShellPath.label")}
								</label>
								<VSCodeTextField
									id="terminal-execa-shell-path-input"
									value={execaShellPath || ""}
									placeholder="/bin/bash"
									className="w-full"
									onInput={(event) =>
										setCachedStateField("execaShellPath", (event.target as HTMLInputElement).value)
									}
									data-testid="terminal-execa-shell-path-input"
								/>
								{/* break-words keeps the long Windows example path inside the panel at narrow widths. */}
								<div className="text-vscode-descriptionForeground text-sm mt-1 break-words">
									{t("settings:terminal.execaShellPath.description")}
								</div>
							</SearchableSetting>
						)}

						{isVSCodeTerminalEnabled && (
							<>
								{/* Profile override — unified dropdown, now below checkbox */}
								<SearchableSetting
									settingId="terminal-profile"
									section="terminal"
									label={t("settings:terminal.profile.label")}>
									<label className="block font-medium mb-1">
										{t("settings:terminal.profile.label")}
									</label>

									<Select
										value={terminalProfile ?? DEFAULT_PROFILE_VALUE}
										onValueChange={(value) =>
											setCachedStateField(
												"terminalProfile",
												value === DEFAULT_PROFILE_VALUE ? undefined : value,
											)
										}>
										<SelectTrigger className="w-full" data-testid="terminal-profile-dropdown">
											<SelectValue placeholder={t("settings:common.select")} />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value={DEFAULT_PROFILE_VALUE}>
												{t("settings:terminal.profile.followVscode")}
											</SelectItem>
											{profileNames.map((name) => (
												<SelectItem key={name} value={name}>
													{name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>

									{!terminalProfile && (
										<div className="mt-2 flex flex-col">
											<Button
												variant="secondary"
												className="py-1"
												onClick={() => {
													onTerminalProfilePickerOpened?.()
													vscode.postMessage({ type: "openTerminalProfilePicker" })
												}}
												data-testid="terminal-profile-configure-button">
												<Terminal />
												{t("settings:terminal.profile.configureButton")}
											</Button>
										</div>
									)}

									{isProfilesLoaded && profileNames.length === 0 && (
										<div
											className="text-vscode-descriptionForeground text-xs mt-1"
											data-testid="terminal-profile-no-profiles-hint">
											{t("settings:terminal.profile.noProfiles")}
										</div>
									)}

									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.profile.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration",
													"settings_terminal_profile",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-inherit-env"
									section="terminal"
									label={t("settings:terminal.inheritEnv.label")}>
									<VSCodeCheckbox
										checked={inheritEnv}
										onChange={(e: any) => {
											setInheritEnv(e.target.checked)
											vscode.postMessage({
												type: "updateVSCodeSetting",
												setting: "terminal.integrated.inheritEnv",
												value: e.target.checked,
											})
										}}
										data-testid="terminal-inherit-env-checkbox">
										<span className="font-medium">{t("settings:terminal.inheritEnv.label")}</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.inheritEnv.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#inherit-environment-variables",
													"settings_terminal_inherit_env",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-shell-integration-timeout"
									section="terminal"
									label={t("settings:terminal.shellIntegrationTimeout.label")}>
									<label className="block font-medium mb-1">
										{t("settings:terminal.shellIntegrationTimeout.label")}
									</label>
									<div className="flex items-center gap-2">
										<Slider
											min={1000}
											max={60000}
											step={1000}
											value={[terminalShellIntegrationTimeout ?? 5000]}
											onValueChange={([value]) =>
												setCachedStateField(
													"terminalShellIntegrationTimeout",
													Math.min(60000, Math.max(1000, value)),
												)
											}
										/>
										<span className="w-10">
											{(terminalShellIntegrationTimeout ?? 5000) / 1000}s
										</span>
									</div>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.shellIntegrationTimeout.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#terminal-shell-integration-timeout",
													"settings_terminal_shell_integration_timeout",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-command-delay"
									section="terminal"
									label={t("settings:terminal.commandDelay.label")}>
									<label className="block font-medium mb-1">
										{t("settings:terminal.commandDelay.label")}
									</label>
									<div className="flex items-center gap-2">
										<Slider
											min={0}
											max={1000}
											step={10}
											value={[terminalCommandDelay ?? 0]}
											onValueChange={([value]) =>
												setCachedStateField(
													"terminalCommandDelay",
													Math.min(1000, Math.max(0, value)),
												)
											}
										/>
										<span className="w-10">
											{t("settings:common.milliseconds", { value: terminalCommandDelay ?? 0 })}
										</span>
									</div>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.commandDelay.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#terminal-command-delay",
													"settings_terminal_command_delay",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-powershell-counter"
									section="terminal"
									label={t("settings:terminal.powershellCounter.label")}>
									<VSCodeCheckbox
										checked={terminalPowershellCounter ?? false}
										onChange={(e: any) =>
											setCachedStateField("terminalPowershellCounter", e.target.checked)
										}
										data-testid="terminal-powershell-counter-checkbox">
										<span className="font-medium">
											{t("settings:terminal.powershellCounter.label")}
										</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.powershellCounter.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#enable-powershell-counter-workaround",
													"settings_terminal_powershell_counter",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-zsh-clear-eol-mark"
									section="terminal"
									label={t("settings:terminal.zshClearEolMark.label")}>
									<VSCodeCheckbox
										checked={terminalZshClearEolMark ?? true}
										onChange={(e: any) =>
											setCachedStateField("terminalZshClearEolMark", e.target.checked)
										}
										data-testid="terminal-zsh-clear-eol-mark-checkbox">
										<span className="font-medium">
											{t("settings:terminal.zshClearEolMark.label")}
										</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.zshClearEolMark.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#clear-zsh-eol-mark",
													"settings_terminal_zsh_clear_eol_mark",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-zsh-oh-my"
									section="terminal"
									label={t("settings:terminal.zshOhMy.label")}>
									<VSCodeCheckbox
										checked={terminalZshOhMy ?? false}
										onChange={(e: any) => setCachedStateField("terminalZshOhMy", e.target.checked)}
										data-testid="terminal-zsh-oh-my-checkbox">
										<span className="font-medium">{t("settings:terminal.zshOhMy.label")}</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.zshOhMy.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#enable-oh-my-zsh-integration",
													"settings_terminal_zsh_oh_my",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-zsh-p10k"
									section="terminal"
									label={t("settings:terminal.zshP10k.label")}>
									<VSCodeCheckbox
										checked={terminalZshP10k ?? false}
										onChange={(e: any) => setCachedStateField("terminalZshP10k", e.target.checked)}
										data-testid="terminal-zsh-p10k-checkbox">
										<span className="font-medium">{t("settings:terminal.zshP10k.label")}</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.zshP10k.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#enable-powerlevel10k-integration",
													"settings_terminal_zsh_p10k",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>

								<SearchableSetting
									settingId="terminal-zdotdir"
									section="terminal"
									label={t("settings:terminal.zdotdir.label")}>
									<VSCodeCheckbox
										checked={terminalZdotdir ?? false}
										onChange={(e: any) => setCachedStateField("terminalZdotdir", e.target.checked)}
										data-testid="terminal-zdotdir-checkbox">
										<span className="font-medium">{t("settings:terminal.zdotdir.label")}</span>
									</VSCodeCheckbox>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										<Trans t={t} i18nKey="settings:terminal.zdotdir.description">
											<VSCodeLink
												href={buildDocLink(
													"features/shell-integration#enable-zdotdir-handling",
													"settings_terminal_zdotdir",
												)}
												style={{ display: "inline" }}>
												{" "}
											</VSCodeLink>
										</Trans>
									</div>
								</SearchableSetting>
							</>
						)}
					</div>
				</div>
			</Section>
		</div>
	)
}
