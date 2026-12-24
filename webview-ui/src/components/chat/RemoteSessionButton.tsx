import { MonitorSmartphone } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { cn } from "@src/lib/utils"
import { Button, Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@src/components/ui"
import { useRooPortal } from "@src/components/ui/hooks/useRooPortal"

import { enabledChatControlClassName } from "./chatControlStyles"

export type RemoteSessionState = "needs-gateway" | "offer" | "active" | "reconnecting"

interface RemoteSessionButtonProps {
	state: RemoteSessionState
	starting: boolean
	/** Also true while a session is still starting, and while it shares another task of this window. */
	canEnd: boolean
	open: boolean
	onOpenChange: (open: boolean) => void
	onStart: () => void
	onEnd: () => void
	onOpenDashboard: () => void
	onOpenSettings: () => void
}

export const RemoteSessionButton = ({
	state,
	starting,
	canEnd,
	open,
	onOpenChange,
	onStart,
	onEnd,
	onOpenDashboard,
	onOpenSettings,
}: RemoteSessionButtonProps) => {
	const { t } = useAppTranslation()
	const portalContainer = useRooPortal("roo-portal")
	const sharing = state === "active" || state === "reconnecting"

	const { title, hint } = {
		"needs-gateway": {
			title: t("chat:task.steerRemotelyNeedsGatewayTitle"),
			hint: t("chat:task.steerRemotelyNeedsGateway"),
		},
		offer: { title: t("chat:task.steerRemotely"), hint: t("chat:task.steerRemotelyHint") },
		active: { title: t("chat:task.steerRemotelyActive"), hint: t("chat:task.steerRemotelyActiveHint") },
		reconnecting: {
			title: t("chat:task.steerRemotelyReconnecting"),
			hint: t("chat:task.steerRemotelyReconnectingHint"),
		},
	}[state]
	const label = sharing ? `${t("chat:task.remoteSession")}: ${title}` : t("chat:task.steerRemotely")

	const closeThen = (action: () => void) => () => {
		onOpenChange(false)
		action()
	}

	return (
		<Popover open={open} onOpenChange={onOpenChange}>
			{/* Always present, so that screen readers announce when the connection drops or comes back. */}
			<span role="status" className="sr-only">
				{sharing ? title : ""}
			</span>
			<StandardTooltip content={sharing ? title : label}>
				<PopoverTrigger asChild>
					<Button
						variant="ghost"
						size="sm"
						aria-label={label}
						data-testid="remote-session-button"
						className={cn(
							"relative text-vscode-foreground opacity-85 hover:text-vscode-foreground",
							"focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder",
							enabledChatControlClassName,
							sharing
								? "gap-1.5 border border-vscode-descriptionForeground/60 px-2 text-xs"
								: "h-7 w-7 p-0",
						)}>
						{sharing ? (
							<>
								<span
									className={cn(
										"size-2 shrink-0 rounded-full",
										state === "active" ? "bg-vscode-charts-green" : "bg-vscode-charts-yellow",
									)}
								/>
								{/* A narrow sidebar has no room for the word beside the context bar. */}
								<span className="max-[400px]:hidden">{t("chat:task.remoteSession")}</span>
								<MonitorSmartphone className="hidden max-[400px]:block" />
							</>
						) : (
							<MonitorSmartphone />
						)}
					</Button>
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				align="end"
				collisionPadding={16}
				container={portalContainer}
				aria-label={title}
				data-testid="remote-session-popover"
				className="max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-32px)] cursor-default overflow-y-auto p-3 text-sm">
				<div className="font-semibold">{title}</div>
				<p className="mt-1 mb-0">{hint}</p>
				<div className="mt-3 flex flex-wrap justify-end gap-2">
					{canEnd ? (
						<Button variant="outline" size="sm" onClick={closeThen(onEnd)}>
							{t("chat:task.endRemoteSession")}
						</Button>
					) : (
						<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
							{t("common:answers.cancel")}
						</Button>
					)}
					{state === "needs-gateway" && (
						<Button variant="primary" size="sm" onClick={closeThen(onOpenSettings)}>
							{t("chat:task.steerRemotelyOpenSettings")}
						</Button>
					)}
					{state === "offer" && (
						<Button variant="primary" size="sm" disabled={starting} aria-busy={starting} onClick={onStart}>
							{starting ? t("chat:task.steerRemotelyStarting") : t("chat:task.steerRemotelyStart")}
						</Button>
					)}
					{state === "active" && (
						<Button variant="primary" size="sm" onClick={closeThen(onOpenDashboard)}>
							{t("chat:task.openRemoteDashboard")}
						</Button>
					)}
				</div>
			</PopoverContent>
		</Popover>
	)
}
