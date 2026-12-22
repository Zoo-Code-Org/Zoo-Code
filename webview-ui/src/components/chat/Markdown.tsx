import { memo } from "react"

import { CopyIconButton } from "@src/components/common/CopyIconButton"
import { useAppTranslation } from "@src/i18n/TranslationContext"

import MarkdownBlock from "../common/MarkdownBlock"

export const Markdown = memo(
	({
		markdown,
		partial,
		showCopyButton = true,
	}: {
		markdown?: string
		partial?: boolean
		showCopyButton?: boolean
	}) => {
		const { t } = useAppTranslation()

		if (!markdown || markdown.length === 0) {
			return null
		}

		return (
			<div className="group/md">
				<div style={{ wordBreak: "break-word", overflowWrap: "anywhere" }}>
					<MarkdownBlock markdown={markdown} />
				</div>
				{showCopyButton && !partial && (
					<div className="mt-1 flex justify-end">
						<CopyIconButton
							text={markdown}
							tooltip={t("chat:copyAsMarkdown")}
							className="opacity-50 group-hover/md:opacity-100 hover:opacity-100"
						/>
					</div>
				)}
			</div>
		)
	},
)
