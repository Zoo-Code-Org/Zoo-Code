import { memo, type MouseEvent, type ReactNode, useState } from "react"
import { Trans } from "react-i18next"
import { SiDiscord, SiReddit, SiX } from "react-icons/si"

import { Package } from "@roo/package"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { vscode } from "@src/utils/vscode"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@src/components/ui"
import { EXTERNAL_LINKS } from "@src/constants/externalLinks"

interface AnnouncementProps {
	hideAnnouncement: () => void
}

/**
 * You must update the `latestAnnouncementId` in ClineProvider for new
 * announcements to show to users. This new id will be compared with what's in
 * state for the 'last announcement shown', and if it's different then the
 * announcement will render. As soon as an announcement is shown, the id will be
 * updated in state. This ensures that announcements are not shown more than
 * once, even if the user doesn't close it themselves.
 * Release-specific copy uses `chat.json` announcement keys. English is drafted
 * first; other locales are updated separately after the copy is approved.
 */

// Brand names, same in every language.
const socialLinks = [
	{ Icon: SiX, label: "X", href: "https://x.com/ZooCodeDev" },
	{ Icon: SiDiscord, label: "Discord", href: EXTERNAL_LINKS.DISCORD },
	{ Icon: SiReddit, label: "Reddit", href: EXTERNAL_LINKS.REDDIT },
]

const Announcement = ({ hideAnnouncement }: AnnouncementProps) => {
	const { t } = useAppTranslation()
	const [open, setOpen] = useState(true)
	const zooPassUrl = t("chat:announcement.release.highlight0Url")
	const zooPassSignupUrl = t("chat:announcement.release.highlight1Url")

	return (
		<Dialog
			open={open}
			onOpenChange={(open) => {
				setOpen(open)

				if (!open) {
					hideAnnouncement()
				}
			}}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("chat:announcement.title", { version: Package.version })}</DialogTitle>
				</DialogHeader>
				<div>
					<div className="mb-4">
						<p className="mb-3">{t("chat:announcement.release.heading")}</p>
						<ul className="list-none p-0 text-sm space-y-1.5">
							<li>
								{t("chat:announcement.release.highlight0")}
								<br />
								<a
									href={zooPassUrl}
									className="text-vscode-textLink-foreground"
									onClick={openExternal(zooPassUrl)}>
									{zooPassUrl}
								</a>
							</li>
							<li>
								{t("chat:announcement.release.highlight1")}
								<br />
								<a
									href={zooPassSignupUrl}
									className="text-vscode-textLink-foreground"
									onClick={openExternal(zooPassSignupUrl)}>
									{zooPassSignupUrl}
								</a>
							</li>
							<li>{t("chat:announcement.release.highlight2")}</li>
						</ul>
					</div>

					<div className="mt-4 text-sm text-center text-vscode-descriptionForeground">
						<div className="flex items-center justify-center gap-4">
							{socialLinks.map(({ Icon, label, href }) => (
								<SocialLink
									key={href}
									icon={<Icon className="w-4 h-4" aria-hidden />}
									label={label}
									href={href}
								/>
							))}
						</div>
					</div>

					<div className="mt-3 text-sm text-center text-vscode-descriptionForeground">
						<Trans t={t} i18nKey="chat:announcement.support" components={{ githubLink: <GitHubLink /> }} />
					</div>
				</div>
			</DialogContent>
		</Dialog>
	)
}

// VS Code's webview bootstrap intercepts clicks on any anchor with an href
// at the document level and opens the URL itself; it never checks
// defaultPrevented, so a click also handled here would open the URL twice.
// Stop propagation so the document-level handler never sees the click.
const openExternal = (url: string) => (event: MouseEvent<HTMLAnchorElement>) => {
	event.preventDefault()
	event.stopPropagation()
	vscode.postMessage({ type: "openExternal", url })
}

const SocialLink = ({ icon, label, href }: { icon: ReactNode; label: string; href: string }) => (
	<a
		href={href}
		className="inline-flex items-center gap-1 text-vscode-textLink-foreground"
		onClick={openExternal(href)}>
		{icon}
		<span className="sr-only">{label}</span>
	</a>
)

const GitHubLink = ({ children }: { children?: ReactNode }) => (
	<a
		href={EXTERNAL_LINKS.GITHUB_REPO}
		className="text-vscode-textLink-foreground underline"
		onClick={openExternal(EXTERNAL_LINKS.GITHUB_REPO)}>
		{children}
	</a>
)

export default memo(Announcement)
