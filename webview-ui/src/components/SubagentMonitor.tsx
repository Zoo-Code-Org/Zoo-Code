import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
	Activity,
	ArrowDown,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	CircleAlert,
	CircleSlash,
	Clock3,
	LoaderCircle,
	Square,
	Workflow,
} from "lucide-react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { SUBAGENT_REQUEST_LIMIT, type SubagentSnapshot as Agent } from "@roo-code/types"
import type { TFunction } from "i18next"
import { FALLBACK_LANGUAGE } from "../i18n/setup"
import { LanguageTranslationProvider, useAppTranslation } from "../i18n/TranslationContext"
import { vscode } from "../utils/vscode"
import { cn } from "../lib/utils"

function stateLabel(t: TFunction, state: Agent["state"]) {
	switch (state) {
		case "queued":
			return t("common:subagents.states.queued")
		case "running":
			return t("common:subagents.states.running")
		case "stopping":
			return t("common:subagents.states.stopping")
		case "cancelled":
			return t("common:subagents.states.cancelled")
		case "succeeded":
			return t("common:subagents.states.succeeded")
		case "failed":
			return t("common:subagents.states.failed")
	}
}

function phaseLabel(t: TFunction, phase: Agent["phase"]) {
	switch (phase) {
		case "request":
			return t("common:subagents.phases.request")
		case "reading":
			return t("common:subagents.phases.reading")
		case "retry":
			return t("common:subagents.phases.retry")
		case "summary":
			return t("common:subagents.phases.summary")
		default:
			return t("common:subagents.phases.starting")
	}
}

function filterLabel(t: TFunction, filter: Filter) {
	switch (filter) {
		case "all":
			return t("common:subagents.filters.all")
		case "active":
			return t("common:subagents.filters.active")
		case "done":
			return t("common:subagents.filters.done")
	}
}

function active(agent: Agent) {
	return agent.state === "running" || agent.state === "queued" || agent.state === "stopping"
}

function StatusIcon({ state }: { state: Agent["state"] }) {
	if (state === "running" || state === "stopping")
		return <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin text-vscode-textLink-foreground" />
	if (state === "succeeded") return <CheckCircle2 className="size-4 shrink-0 text-vscode-charts-green" />
	if (state === "failed") return <CircleAlert className="size-4 shrink-0 text-vscode-errorForeground" />
	if (state === "queued") return <Clock3 className="size-4 shrink-0 text-vscode-descriptionForeground" />
	return <CircleSlash className="size-4 shrink-0 text-vscode-descriptionForeground" />
}

function elapsed(agent: Agent, now: number) {
	if (!agent.started) return "–"
	const seconds = Math.max(0, Math.floor(((agent.ended ?? now) - agent.started) / 1000))
	return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
}

const Answer = memo(function Answer({ text }: { text: string }) {
	return (
		<ReactMarkdown remarkPlugins={[remarkGfm]} disallowedElements={["a", "img", "input"]} unwrapDisallowed>
			{text}
		</ReactMarkdown>
	)
})

function Detail({ agent, now }: { agent: Agent; now: number }) {
	const { t } = useAppTranslation()
	const container = useRef<HTMLDivElement>(null)
	const [follow, setFollow] = useState(agent.state === "running" || agent.state === "queued")
	const live = active(agent)
	const stoppable = agent.state === "running" || agent.state === "queued"
	useLayoutEffect(() => {
		const node = container.current
		if (follow && node) node.scrollTop = node.scrollHeight
	}, [agent.output, follow, agent.error])
	const phase = phaseLabel(t, agent.phase)
	const reason =
		agent.stopReason === "timeout"
			? t("common:subagents.stopReasons.timeout")
			: agent.stopReason === "disabled"
				? t("common:subagents.stopReasons.disabled")
				: agent.error
	return (
		<section className="flex min-w-0 min-h-0 flex-1 flex-col" aria-label={agent.title}>
			<header className="border-b border-vscode-panel-border px-4 py-3">
				<div className="flex items-start justify-between gap-3">
					<h2
						className="m-0 text-[1.05rem] font-semibold leading-snug [overflow-wrap:anywhere] line-clamp-3"
						title={agent.title}>
						{agent.title}
					</h2>
					{stoppable && (
						<button
							className="flex shrink-0 items-center gap-1.5 rounded bg-vscode-button-secondaryBackground px-3 py-1.5 text-vscode-button-secondaryForeground hover:bg-vscode-button-hoverBackground hover:text-vscode-button-foreground"
							onClick={() => vscode.postMessage({ type: "stopSubagent", text: agent.id })}>
							<Square className="size-3" fill="currentColor" />
							{t("common:subagents.stop")}
						</button>
					)}
				</div>
				<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-vscode-descriptionForeground tabular-nums">
					<span role="status" className="flex items-center gap-1.5 font-medium text-vscode-foreground">
						<StatusIcon state={agent.state} />
						{stateLabel(t, agent.state)}
					</span>
					<span>{elapsed(agent, now)}</span>
					<span>{t("common:subagents.tokens", { count: agent.tokens })}</span>
					<span title={agent.parent}>
						{t("common:subagents.parentTask", { id: agent.parent.slice(0, 8) })}
					</span>
				</div>
				{(agent.activity || agent.state === "running") && (
					<div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded bg-vscode-list-hoverBackground px-3 py-2 text-sm">
						<span className="inline-flex items-center gap-1.5">
							<Activity className="size-3.5" />
							{agent.state === "running" ? phase : t("common:subagents.phases.request")}{" "}
							{agent.request && agent.request + "/" + SUBAGENT_REQUEST_LIMIT}
						</span>
						{agent.activity && (
							<span
								title={agent.activity}
								className="line-clamp-2 font-mono text-vscode-descriptionForeground [overflow-wrap:anywhere]">
								{agent.activity}
							</span>
						)}
					</div>
				)}
			</header>
			{reason && (
				<div
					role="alert"
					className="mx-4 mt-3 flex items-start gap-2 text-vscode-errorForeground [overflow-wrap:anywhere]">
					<CircleAlert className="size-4 shrink-0" />
					{reason}
				</div>
			)}
			<div className="relative min-h-0 flex-1">
				<div
					ref={container}
					className="h-full overflow-auto px-4 py-3"
					onScroll={(event) => {
						const node = event.currentTarget
						setFollow(node.scrollHeight - node.scrollTop - node.clientHeight < 28)
					}}>
					{agent.output ? (
						<>
							<h3 className="m-0 mb-3 text-xs font-medium text-vscode-descriptionForeground">
								{live
									? t("common:subagents.output")
									: agent.state === "succeeded"
										? t("common:subagents.answer")
										: t("common:subagents.partial")}
							</h3>
							<div className="leading-relaxed [overflow-wrap:anywhere] [&_h1]:text-lg [&_h2]:text-lg [&_h3]:text-base [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-vscode-list-hoverBackground [&_pre]:p-3 [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_td]:p-1.5 [&_th]:border [&_th]:p-1.5 [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-5 [&_ul]:pl-5">
								<Answer text={agent.output} />
							</div>
						</>
					) : agent.state === "queued" ? (
						<p className="text-vscode-descriptionForeground">{t("common:subagents.waiting")}</p>
					) : null}
				</div>
				{!follow && agent.state === "running" && agent.output && (
					<button
						className="absolute bottom-3 right-4 flex items-center gap-1 rounded-full bg-vscode-button-background px-3 py-1.5 text-vscode-button-foreground shadow-lg"
						onClick={() => setFollow(true)}>
						<ArrowDown className="size-3.5" />
						{t("common:subagents.latest")}
					</button>
				)}
			</div>
		</section>
	)
}

type Filter = "all" | "active" | "done"
function SubagentMonitorContent({ onLanguageChange }: { onLanguageChange: (language: string) => void }) {
	const { t } = useAppTranslation()
	const [agents, setAgents] = useState<Agent[]>([])
	const [now, setNow] = useState(Date.now)
	const [selection, setSelection] = useState<string | undefined>(() => {
		const saved = vscode.getState()
		return typeof saved === "string" ? saved : undefined
	})
	const [filter, setFilter] = useState<Filter>("all")
	const [collapsed, setCollapsed] = useState(false)
	useEffect(() => {
		const receive = (event: MessageEvent) => {
			if (event.data?.type === "subagentLanguage" && typeof event.data.language === "string") {
				onLanguageChange(event.data.language)
				return
			}
			if (event.data?.type !== "subagentSnapshot" || !Array.isArray(event.data.agents)) return
			setAgents(event.data.agents)
		}
		window.addEventListener("message", receive)
		vscode.postMessage({ type: "subagentMonitorReady" })
		const timer = setInterval(() => setNow(Date.now()), 1000)
		return () => {
			clearInterval(timer)
			window.removeEventListener("message", receive)
		}
	}, [onLanguageChange])
	const running = agents.filter(active)
	const finished = agents.filter((agent) => !active(agent))
	const lists = { all: agents, active: running, done: finished }
	const visible = lists[filter]
	const selected =
		visible.find((agent) => agent.id === selection) ??
		visible.find((agent) => agent.state === "running") ??
		visible[0]
	const selectedId = selected?.id
	useEffect(() => {
		if (selectedId) {
			setSelection(selectedId)
			vscode.setState(selectedId)
		}
	}, [selectedId])
	return (
		<main className="flex h-screen flex-col overflow-hidden bg-vscode-editor-background text-vscode-editor-foreground">
			<header className="flex shrink-0 flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-vscode-panel-border px-4 py-2.5">
				<h1 className="m-0 flex items-center gap-2 text-base font-semibold">
					<Workflow className="size-4 text-vscode-textLink-foreground" />
					{t("common:subagents.title")}
				</h1>
				<div className="flex gap-1" role="group" aria-label={t("common:subagents.filtersLabel")}>
					{(["all", "active", "done"] as const).map((key) => (
						<button
							key={key}
							aria-pressed={filter === key}
							className={cn(
								"flex items-center gap-1.5 rounded px-2.5 py-1.5 text-sm",
								filter === key
									? "bg-vscode-badge-background text-vscode-badge-foreground"
									: "text-vscode-descriptionForeground hover:bg-vscode-list-hoverBackground",
							)}
							onClick={() => {
								setFilter(key)
								setCollapsed(false)
							}}>
							{filterLabel(t, key)} <span className="tabular-nums">{lists[key].length}</span>
						</button>
					))}
				</div>
			</header>
			{!selected ? (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 text-vscode-descriptionForeground">
					<Workflow className="size-8 opacity-60" />
					{agents.length ? t("common:subagents.none") : t("common:subagents.empty")}
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col min-[680px]:flex-row">
					<nav
						aria-label={t("common:subagents.list")}
						className="flex max-h-[34vh] shrink-0 flex-col border-b border-vscode-panel-border min-[680px]:max-h-none min-[680px]:w-[32%] min-[680px]:min-w-[220px] min-[680px]:max-w-[340px] min-[680px]:border-b-0 min-[680px]:border-r">
						<button
							aria-expanded={!collapsed}
							onClick={() => setCollapsed(!collapsed)}
							className="flex shrink-0 items-center gap-1 px-3 py-2 text-xs text-vscode-descriptionForeground min-[680px]:hidden">
							{collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
							{t("common:subagents.list")} ({visible.length})
						</button>
						<div className={cn("min-h-0 overflow-y-auto", collapsed && "hidden min-[680px]:block")}>
							{visible.map((agent) => (
								<button
									key={agent.id}
									aria-pressed={agent.id === selected.id}
									title={agent.title}
									className={cn(
										"flex w-full items-start gap-2.5 border-l-2 px-3 py-2.5 text-left",
										agent.id === selected.id
											? "border-vscode-focusBorder bg-vscode-list-hoverBackground"
											: "border-transparent hover:bg-vscode-list-hoverBackground",
									)}
									onClick={() => setSelection(agent.id)}>
									<StatusIcon state={agent.state} />
									<span className="min-w-0 flex-1">
										<span className="block truncate font-medium">{agent.title}</span>
										<span className="mt-1 flex items-center justify-between gap-2 text-xs text-vscode-descriptionForeground">
											<span className="truncate">
												{agent.state === "running" && agent.phase === "retry"
													? t("common:subagents.phases.retry")
													: stateLabel(t, agent.state)}{" "}
												· {agent.id.slice(0, 6)}
											</span>
											<span className="tabular-nums">{elapsed(agent, now)}</span>
										</span>
									</span>
								</button>
							))}
						</div>
					</nav>
					<Detail key={selected.id} agent={selected} now={now} />
				</div>
			)}
		</main>
	)
}

export function SubagentMonitor({ language: initialLanguage }: { language?: string } = {}) {
	const [language, setLanguage] = useState(
		() => initialLanguage || document.documentElement.lang || FALLBACK_LANGUAGE,
	)

	useEffect(() => {
		document.documentElement.lang = language
	}, [language])

	return (
		<LanguageTranslationProvider language={language}>
			<SubagentMonitorContent onLanguageChange={setLanguage} />
		</LanguageTranslationProvider>
	)
}
