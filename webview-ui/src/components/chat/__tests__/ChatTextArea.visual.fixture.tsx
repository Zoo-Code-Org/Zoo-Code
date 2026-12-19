import React, { useState } from "react"
import { providerIdentifiers } from "@roo-code/types"

import { defaultModeSlug, type Mode } from "@roo/modes"
import { AppProviders } from "../../../../playwright/AppProviders"
import { ChatTextArea } from "../ChatTextArea"

export function ChatTextAreaStory({ narrowRussian = false }: { narrowRussian?: boolean }) {
	const [inputValue, setInputValue] = useState("")
	const [selectedImages, setSelectedImages] = useState<string[]>([])
	const [, setMode] = useState<Mode>(defaultModeSlug)

	return (
		<AppProviders
			initialState={{
				language: narrowRussian ? "ru" : "en",
				autoApprovalEnabled: narrowRussian,
				...(narrowRussian && {
					alwaysAllowReadOnly: true,
					alwaysAllowWrite: true,
					alwaysAllowBrowser: true,
					currentApiConfigName: "Длинное название рабочего профиля",
					listApiConfigMeta: Array.from({ length: 10 }, (_, index) => ({
						id: `profile-${index}`,
						name: index === 0 ? "Длинное название рабочего профиля" : `Рабочий профиль ${index}`,
						modelId: "deepseek-v4-pro",
					})),
				}),
				apiConfiguration: {
					apiProvider: narrowRussian ? providerIdentifiers.deepseek : providerIdentifiers.gemini,
					apiModelId: narrowRussian ? "deepseek-v4-pro" : "gemini-3.8-flash",
					reasoningEffort: "high",
				},
			}}>
			<div
				data-testid="chat-text-area-story"
				className="w-[488px] max-w-full rounded-lg border border-vscode-panel-border bg-vscode-editor-background p-3">
				<ChatTextArea
					inputValue={inputValue}
					setInputValue={setInputValue}
					sendingDisabled={false}
					selectApiConfigDisabled={false}
					placeholderText={narrowRussian ? "Что создадим?" : "Build anything"}
					selectedImages={selectedImages}
					setSelectedImages={setSelectedImages}
					onSend={() => undefined}
					onSelectImages={() => undefined}
					shouldDisableImages={false}
					setMode={setMode}
					mode={defaultModeSlug}
					modeShortcutText="Ctrl+. for next mode"
				/>
			</div>
		</AppProviders>
	)
}
