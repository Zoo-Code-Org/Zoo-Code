import { FormEvent, HTMLAttributes, useState } from "react"
import { AlertTriangle, X } from "lucide-react"
import { Trans } from "react-i18next"
import { Package } from "@roo/package"

import { useAppTranslation } from "@/i18n/TranslationContext"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { vscode } from "@/utils/vscode"
import { Button, Input, Slider } from "@/components/ui"

import { SetCachedStateField } from "./types"
import { SectionHeader } from "./SectionHeader"
import { Section } from "./Section"
import { SearchableSetting } from "./SearchableSetting"
import { FilePatternAllowlist } from "./FilePatternAllowlist"
import { AutoApproveToggle } from "./AutoApproveToggle"
import { MaxLimitInputs } from "./MaxLimitInputs"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutoApprovalState } from "@/hooks/useAutoApprovalState"
import { useAutoApprovalToggles } from "@/hooks/useAutoApprovalToggles"

function OutsideWorkspaceWarning({ active, text }: { active?: boolean; text: string }) {
	return (
		<div
			className={
				active
					? "mt-1.5 flex items-start gap-1.5 rounded border border-vscode-editorWarning-foreground/40 bg-vscode-editorWarning-foreground/10 px-2 py-1.5 text-xs text-vscode-editorWarning-foreground"
					: "mt-1 flex items-start gap-1.5 text-xs text-vscode-editorWarning-foreground"
			}>
			<AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
			<span>{text}</span>
		</div>
	)
}

type AutoApproveSettingsProps = HTMLAttributes<HTMLDivElement> & {
	alwaysAllowReadOnly?: boolean
	alwaysAllowReadOnlyOutsideWorkspace?: boolean
	allowedReadFiles?: string[]
	alwaysAllowWrite?: boolean
	alwaysAllowWriteOutsideWorkspace?: boolean
	alwaysAllowWriteProtected?: boolean
	allowedWriteFiles?: string[]
	alwaysAllowMcp?: boolean
	alwaysAllowModeSwitch?: boolean
	alwaysAllowSubtasks?: boolean
	alwaysAllowExecute?: boolean
	alwaysAllowExecuteOutsideWorkspace?: boolean
	destructiveCommandGuardEnabled?: boolean
	alwaysDenyUnapprovedCommands?: boolean
	alwaysAllowFollowupQuestions?: boolean
	alwaysAllowBrowser?: boolean
	alwaysAllowBrowserOutsideWorkspace?: boolean
	followupAutoApproveTimeoutMs?: number
	allowedCommands?: string[]
	allowedMaxRequests?: number | undefined
	allowedMaxCost?: number | undefined
	deniedCommands?: string[]
	setCachedStateField: SetCachedStateField<
		| "alwaysAllowReadOnly"
		| "alwaysAllowReadOnlyOutsideWorkspace"
		| "allowedReadFiles"
		| "alwaysAllowWrite"
		| "alwaysAllowWriteOutsideWorkspace"
		| "alwaysAllowWriteProtected"
		| "allowedWriteFiles"
		| "alwaysAllowMcp"
		| "alwaysAllowModeSwitch"
		| "alwaysAllowSubtasks"
		| "alwaysAllowExecute"
		| "alwaysAllowExecuteOutsideWorkspace"
		| "destructiveCommandGuardEnabled"
		| "alwaysDenyUnapprovedCommands"
		| "alwaysAllowFollowupQuestions"
		| "alwaysAllowBrowser"
		| "alwaysAllowBrowserOutsideWorkspace"
		| "followupAutoApproveTimeoutMs"
		| "allowedCommands"
		| "allowedMaxRequests"
		| "allowedMaxCost"
		| "deniedCommands"
	>
}

// The toolkit checkbox delivers change events retargeted to its custom-element host, which mirrors
// `checked` without being an HTMLInputElement; a directly rendered input is one. Match on the
// property so both target shapes update the setting, and decline targets that carry no boolean
// `checked` rather than writing `undefined` through the guard.
const isCheckboxTarget = (target: EventTarget | null): target is EventTarget & { checked: boolean } =>
	target !== null && "checked" in target && typeof target.checked === "boolean"

export const AutoApproveSettings = ({
	alwaysAllowReadOnly,
	alwaysAllowReadOnlyOutsideWorkspace,
	allowedReadFiles,
	alwaysAllowWrite,
	alwaysAllowWriteOutsideWorkspace,
	alwaysAllowWriteProtected,
	allowedWriteFiles,
	alwaysAllowMcp,
	alwaysAllowModeSwitch,
	alwaysAllowSubtasks,
	alwaysAllowExecute,
	alwaysAllowExecuteOutsideWorkspace,
	destructiveCommandGuardEnabled,
	alwaysDenyUnapprovedCommands,
	alwaysAllowFollowupQuestions,
	alwaysAllowBrowser,
	alwaysAllowBrowserOutsideWorkspace,
	followupAutoApproveTimeoutMs = 60000,
	allowedCommands,
	allowedMaxRequests,
	allowedMaxCost,
	deniedCommands,
	setCachedStateField,
	...props
}: AutoApproveSettingsProps) => {
	const { t } = useAppTranslation()
	const [commandInput, setCommandInput] = useState("")
	const [deniedCommandInput, setDeniedCommandInput] = useState("")
	const { autoApprovalEnabled, setAutoApprovalEnabled } = useExtensionState()

	const toggles = useAutoApprovalToggles()

	const { effectiveAutoApprovalEnabled } = useAutoApprovalState(toggles, autoApprovalEnabled)

	const handleAddCommand = () => {
		const currentCommands = allowedCommands ?? []

		if (commandInput && !currentCommands.includes(commandInput)) {
			const newCommands = [...currentCommands, commandInput]
			setCachedStateField("allowedCommands", newCommands)
			setCommandInput("")
		}
	}

	const handleAddDeniedCommand = () => {
		const currentCommands = deniedCommands ?? []

		if (deniedCommandInput && !currentCommands.includes(deniedCommandInput)) {
			const newCommands = [...currentCommands, deniedCommandInput]
			setCachedStateField("deniedCommands", newCommands)
			setDeniedCommandInput("")
		}
	}

	return (
		<div {...props}>
			<SectionHeader>{t("settings:sections.autoApprove")}</SectionHeader>

			<Section>
				<div className="space-y-4">
					<SearchableSetting
						settingId="auto-approve-enabled"
						section="autoApprove"
						label={t("settings:autoApprove.enabled")}>
						<VSCodeCheckbox
							checked={effectiveAutoApprovalEnabled}
							aria-label={t("settings:autoApprove.toggleAriaLabel")}
							onChange={() => {
								const newValue = !(autoApprovalEnabled ?? false)
								setAutoApprovalEnabled(newValue)
								vscode.postMessage({ type: "autoApprovalEnabled", bool: newValue })
							}}>
							<span className="font-medium">{t("settings:autoApprove.enabled")}</span>
						</VSCodeCheckbox>
						<div className="text-vscode-descriptionForeground text-sm mt-1">
							<p>{t("settings:autoApprove.description")}</p>
							<p>
								<Trans
									t={t}
									i18nKey="settings:autoApprove.toggleShortcut"
									components={{
										SettingsLink: (
											<a
												href="#"
												className="text-vscode-textLink-foreground hover:underline cursor-pointer"
												onClick={(e) => {
													e.preventDefault()
													// Send message to open keyboard shortcuts with search for toggle command
													vscode.postMessage({
														type: "openKeyboardShortcuts",
														text: `${Package.name}.toggleAutoApprove`,
													})
												}}
											/>
										),
									}}
								/>
							</p>
						</div>
					</SearchableSetting>

					<AutoApproveToggle
						alwaysAllowReadOnly={alwaysAllowReadOnly}
						alwaysAllowWrite={alwaysAllowWrite}
						alwaysAllowMcp={alwaysAllowMcp}
						alwaysAllowModeSwitch={alwaysAllowModeSwitch}
						alwaysAllowSubtasks={alwaysAllowSubtasks}
						alwaysAllowExecute={alwaysAllowExecute}
						alwaysAllowFollowupQuestions={alwaysAllowFollowupQuestions}
						alwaysAllowBrowser={alwaysAllowBrowser}
						onToggle={(key, value) => setCachedStateField(key, value)}
					/>

					<MaxLimitInputs
						allowedMaxRequests={allowedMaxRequests}
						allowedMaxCost={allowedMaxCost}
						onMaxRequestsChange={(value) => setCachedStateField("allowedMaxRequests", value)}
						onMaxCostChange={(value) => setCachedStateField("allowedMaxCost", value)}
					/>
				</div>

				{/* ADDITIONAL SETTINGS */}

				{alwaysAllowReadOnly && (
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<div className="flex items-center gap-4 font-bold">
							<span className="codicon codicon-eye" />
							<div>{t("settings:autoApprove.readOnly.label")}</div>
						</div>
						<SearchableSetting
							settingId="auto-approve-readonly-outside-workspace"
							section="autoApprove"
							label={t("settings:autoApprove.readOnly.outsideWorkspace.label")}>
							<VSCodeCheckbox
								checked={alwaysAllowReadOnlyOutsideWorkspace}
								onChange={(e: any) =>
									setCachedStateField("alwaysAllowReadOnlyOutsideWorkspace", e.target.checked)
								}
								data-testid="always-allow-readonly-outside-workspace-checkbox">
								<span className="font-medium">
									{t("settings:autoApprove.readOnly.outsideWorkspace.label")}
								</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.readOnly.outsideWorkspace.description")}
							</div>
							<OutsideWorkspaceWarning
								active={alwaysAllowReadOnlyOutsideWorkspace}
								text={t("settings:autoApprove.readOnly.outsideWorkspace.warning")}
							/>
						</SearchableSetting>
					</div>
				)}

				{alwaysAllowWrite && (
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<div className="flex items-center gap-4 font-bold">
							<span className="codicon codicon-edit" />
							<div>{t("settings:autoApprove.write.label")}</div>
						</div>
						<SearchableSetting
							settingId="auto-approve-write-outside-workspace"
							section="autoApprove"
							label={t("settings:autoApprove.write.outsideWorkspace.label")}>
							<VSCodeCheckbox
								checked={alwaysAllowWriteOutsideWorkspace}
								onChange={(e: any) =>
									setCachedStateField("alwaysAllowWriteOutsideWorkspace", e.target.checked)
								}
								data-testid="always-allow-write-outside-workspace-checkbox">
								<span className="font-medium">
									{t("settings:autoApprove.write.outsideWorkspace.label")}
								</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.write.outsideWorkspace.description")}
							</div>
							<OutsideWorkspaceWarning
								active={alwaysAllowWriteOutsideWorkspace}
								text={t("settings:autoApprove.write.outsideWorkspace.warning")}
							/>
						</SearchableSetting>

						<SearchableSetting
							settingId="auto-approve-write-protected"
							section="autoApprove"
							label={t("settings:autoApprove.write.protected.label")}>
							<VSCodeCheckbox
								checked={alwaysAllowWriteProtected}
								onChange={(e: any) =>
									setCachedStateField("alwaysAllowWriteProtected", e.target.checked)
								}
								data-testid="always-allow-write-protected-checkbox">
								<span className="font-medium">{t("settings:autoApprove.write.protected.label")}</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1 mb-3">
								{t("settings:autoApprove.write.protected.description")}
							</div>
						</SearchableSetting>
					</div>
				)}

				{/*
				 * Shown regardless of the category toggles above: listing a file
				 * here is what grants access to it, so it must be reachable
				 * without first granting that access to everything.
				 */}
				<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
					<div className="flex items-center gap-4 font-bold">
						<span className="codicon codicon-file" />
						<div>{t("settings:autoApprove.allowlists.label")}</div>
					</div>

					{/* The pattern syntax is shared by every allowlist below. */}
					<div className="text-vscode-descriptionForeground text-sm">
						{t("settings:autoApprove.allowlists.description")}
					</div>

					<FilePatternAllowlist
						field="allowedReadFiles"
						settingId="auto-approve-allowed-read-files"
						testIdPrefix="allowed-read-file"
						translationKey="readFiles"
						patterns={allowedReadFiles}
						setCachedStateField={setCachedStateField}
					/>

					<FilePatternAllowlist
						field="allowedWriteFiles"
						settingId="auto-approve-allowed-write-files"
						testIdPrefix="allowed-write-file"
						translationKey="writeFiles"
						patterns={allowedWriteFiles}
						setCachedStateField={setCachedStateField}
					/>
				</div>

				{alwaysAllowFollowupQuestions && (
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<div className="flex items-center gap-4 font-bold">
							<span className="codicon codicon-question" />
							<div>{t("settings:autoApprove.followupQuestions.label")}</div>
						</div>
						<SearchableSetting
							settingId="auto-approve-followup-timeout"
							section="autoApprove"
							label={t("settings:autoApprove.followupQuestions.timeoutLabel")}>
							<div className="flex items-center gap-2">
								<Slider
									min={1000}
									max={300000}
									step={1000}
									value={[followupAutoApproveTimeoutMs]}
									onValueChange={([value]) =>
										setCachedStateField("followupAutoApproveTimeoutMs", value)
									}
									data-testid="followup-timeout-slider"
								/>
								<span className="w-20">{followupAutoApproveTimeoutMs / 1000}s</span>
							</div>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.followupQuestions.timeoutLabel")}
							</div>
						</SearchableSetting>
					</div>
				)}

				{alwaysAllowBrowser && (
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<div className="flex items-center gap-4 font-bold">
							<span className="codicon codicon-globe" />
							<div>{t("settings:autoApprove.browser.label")}</div>
						</div>
						<SearchableSetting
							settingId="auto-approve-browser-outside-workspace"
							section="autoApprove"
							label={t("settings:autoApprove.browser.outsideWorkspace.label")}>
							<VSCodeCheckbox
								checked={alwaysAllowBrowserOutsideWorkspace}
								onChange={(e: any) =>
									setCachedStateField("alwaysAllowBrowserOutsideWorkspace", e.target.checked)
								}
								data-testid="always-allow-browser-outside-workspace-checkbox">
								<span className="font-medium">
									{t("settings:autoApprove.browser.outsideWorkspace.label")}
								</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.browser.outsideWorkspace.description")}
							</div>
							<OutsideWorkspaceWarning
								active={alwaysAllowBrowserOutsideWorkspace}
								text={t("settings:autoApprove.browser.outsideWorkspace.warning")}
							/>
						</SearchableSetting>
					</div>
				)}

				{alwaysAllowExecute && (
					<div className="flex flex-col gap-3 pl-3 border-l-2 border-vscode-button-background">
						<div className="flex items-center gap-4 font-bold">
							<span className="codicon codicon-terminal" />
							<div>{t("settings:autoApprove.execute.label")}</div>
						</div>

						{alwaysAllowExecuteOutsideWorkspace !== undefined && (
							<SearchableSetting
								settingId="auto-approve-execute-outside-workspace"
								section="autoApprove"
								label={t("settings:autoApprove.execute.outsideWorkspace.label")}>
								<VSCodeCheckbox
									checked={alwaysAllowExecuteOutsideWorkspace}
									onChange={(e: any) =>
										setCachedStateField("alwaysAllowExecuteOutsideWorkspace", e.target.checked)
									}
									data-testid="always-allow-execute-outside-workspace-checkbox">
									<span className="font-medium">
										{t("settings:autoApprove.execute.outsideWorkspace.label")}
									</span>
								</VSCodeCheckbox>
								<div className="text-vscode-descriptionForeground text-sm mt-1">
									{t("settings:autoApprove.execute.outsideWorkspace.description")}
								</div>
								<OutsideWorkspaceWarning
									active={alwaysAllowExecuteOutsideWorkspace}
									text={t("settings:autoApprove.execute.outsideWorkspace.warning")}
								/>
							</SearchableSetting>
						)}

						<SearchableSetting
							settingId="auto-approve-destructive-command-guard"
							section="autoApprove"
							label={t("settings:autoApprove.execute.destructiveCommandGuard.label")}>
							<VSCodeCheckbox
								checked={destructiveCommandGuardEnabled}
								onChange={(e: any) =>
									setCachedStateField("destructiveCommandGuardEnabled", e.target.checked)
								}
								data-testid="destructive-command-guard-checkbox">
								<span className="font-medium">
									{t("settings:autoApprove.execute.destructiveCommandGuard.label")}
								</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.execute.destructiveCommandGuard.description")}
							</div>
						</SearchableSetting>

						{/* Visible in both DCG modes: it replaces the hidden command
							   lists as the fail-closed policy in hands-free setups. */}
						<SearchableSetting
							settingId="auto-approve-auto-deny-unapproved"
							section="autoApprove"
							label={t("settings:autoApprove.execute.autoDeny.label")}>
							<VSCodeCheckbox
								checked={alwaysDenyUnapprovedCommands}
								onChange={(e: Event | FormEvent<HTMLElement>) => {
									if (!isCheckboxTarget(e.target)) {
										return
									}
									setCachedStateField("alwaysDenyUnapprovedCommands", e.target.checked)
								}}
								data-testid="auto-deny-unapproved-checkbox">
								<span className="font-medium">{t("settings:autoApprove.execute.autoDeny.label")}</span>
							</VSCodeCheckbox>
							<div className="text-vscode-descriptionForeground text-sm mt-1">
								{t("settings:autoApprove.execute.autoDeny.description")}
							</div>
						</SearchableSetting>

						{!destructiveCommandGuardEnabled && (
							<>
								<SearchableSetting
									settingId="auto-approve-allowed-commands"
									section="autoApprove"
									label={t("settings:autoApprove.execute.allowedCommands")}>
									<label className="block font-medium mb-1" data-testid="allowed-commands-heading">
										{t("settings:autoApprove.execute.allowedCommands")}
									</label>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										{t("settings:autoApprove.execute.allowedCommandsDescription")}
									</div>
								</SearchableSetting>

								<div className="flex gap-2">
									<Input
										value={commandInput}
										onChange={(e: any) => setCommandInput(e.target.value)}
										onKeyDown={(e: any) => {
											if (e.key === "Enter") {
												e.preventDefault()
												handleAddCommand()
											}
										}}
										placeholder={t("settings:autoApprove.execute.commandPlaceholder")}
										className="grow"
										data-testid="command-input"
									/>
									<Button className="h-8" onClick={handleAddCommand} data-testid="add-command-button">
										{t("settings:autoApprove.execute.addButton")}
									</Button>
								</div>

								<div className="flex flex-wrap gap-2">
									{(allowedCommands ?? []).map((cmd, index) => (
										<Button
											key={index}
											variant="secondary"
											data-testid={`remove-command-${index}`}
											onClick={() => {
												const newCommands = (allowedCommands ?? []).filter(
													(_, i) => i !== index,
												)
												setCachedStateField("allowedCommands", newCommands)
											}}>
											<div className="flex flex-row items-center gap-1">
												<div>{cmd}</div>
												<X className="text-foreground scale-75" />
											</div>
										</Button>
									))}
								</div>

								{/* Denied Commands Section */}
								<SearchableSetting
									settingId="auto-approve-denied-commands"
									section="autoApprove"
									label={t("settings:autoApprove.execute.deniedCommands")}
									className="mt-6">
									<label className="block font-medium mb-1" data-testid="denied-commands-heading">
										{t("settings:autoApprove.execute.deniedCommands")}
									</label>
									<div className="text-vscode-descriptionForeground text-sm mt-1">
										{t("settings:autoApprove.execute.deniedCommandsDescription")}
									</div>
								</SearchableSetting>

								<div className="flex gap-2">
									<Input
										value={deniedCommandInput}
										onChange={(e: any) => setDeniedCommandInput(e.target.value)}
										onKeyDown={(e: any) => {
											if (e.key === "Enter") {
												e.preventDefault()
												handleAddDeniedCommand()
											}
										}}
										placeholder={t("settings:autoApprove.execute.deniedCommandPlaceholder")}
										className="grow"
										data-testid="denied-command-input"
									/>
									<Button
										className="h-8"
										onClick={handleAddDeniedCommand}
										data-testid="add-denied-command-button">
										{t("settings:autoApprove.execute.addButton")}
									</Button>
								</div>

								<div className="flex flex-wrap gap-2">
									{(deniedCommands ?? []).map((cmd, index) => (
										<Button
											key={index}
											variant="secondary"
											data-testid={`remove-denied-command-${index}`}
											onClick={() => {
												const newCommands = (deniedCommands ?? []).filter((_, i) => i !== index)
												setCachedStateField("deniedCommands", newCommands)
											}}>
											<div className="flex flex-row items-center gap-1">
												<div>{cmd}</div>
												<X className="text-foreground scale-75" />
											</div>
										</Button>
									))}
								</div>
							</>
						)}
					</div>
				)}
			</Section>
		</div>
	)
}
