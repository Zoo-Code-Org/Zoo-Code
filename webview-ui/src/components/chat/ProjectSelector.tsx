import { useMemo, useState } from "react"
import { Check, ChevronDown, Folder, FolderPlus, Search, X } from "lucide-react"

import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@/components/ui"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"

import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"

const SEARCH_THRESHOLD = 6

function getFolderName(folderPath: string): string {
	const parts = folderPath.split(/[\\/]/).filter(Boolean)
	return parts[parts.length - 1] ?? folderPath
}

interface ProjectOption {
	path: string
	name: string
	isCurrent: boolean
}

export function ProjectSelector() {
	const { t } = useAppTranslation()
	const { cwd, taskHistory } = useExtensionState()
	const [open, setOpen] = useState(false)
	const [searchValue, setSearchValue] = useState("")
	const portalContainer = useRooPortal("roo-portal")

	const projects = useMemo<ProjectOption[]>(() => {
		const seen = new Set<string>()
		const list: ProjectOption[] = []

		if (cwd) {
			seen.add(cwd)
			list.push({ path: cwd, name: getFolderName(cwd), isCurrent: true })
		}

		for (const item of taskHistory ?? []) {
			const workspacePath = item?.workspace?.trim()
			if (!workspacePath || seen.has(workspacePath)) continue
			seen.add(workspacePath)
			list.push({ path: workspacePath, name: getFolderName(workspacePath), isCurrent: false })
		}

		return list
	}, [cwd, taskHistory])

	const filteredProjects = useMemo(() => {
		const q = searchValue.trim().toLowerCase()
		if (!q) return projects
		return projects.filter(
			(project) => project.name.toLowerCase().includes(q) || project.path.toLowerCase().includes(q),
		)
	}, [projects, searchValue])

	const currentName = cwd ? getFolderName(cwd) : t("chat:projectSelector.noProject")
	const showSearch = projects.length > SEARCH_THRESHOLD

	const handleSelectProject = (projectPath: string) => {
		setOpen(false)
		setSearchValue("")
		if (projectPath === cwd) return
		vscode.postMessage({ type: "openProjectFolder", text: projectPath })
	}

	const handleOpenNewProject = () => {
		setOpen(false)
		setSearchValue("")
		vscode.postMessage({ type: "openProjectFolder" })
	}

	return (
		<Popover
			open={open}
			onOpenChange={(nextOpen) => {
				setOpen(nextOpen)
				if (!nextOpen) setSearchValue("")
			}}>
			<StandardTooltip
				open={open ? false : undefined}
				content={cwd || currentName}
				className={chatTriggerTooltipClassName}>
				<PopoverTrigger
					data-testid="project-selector-trigger"
					aria-label={
						cwd
							? t("chat:projectSelector.currentProject", { name: currentName })
							: t("chat:projectSelector.selectProject")
					}
					className={cn(
						"inline-flex min-w-0 max-w-44 items-center gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-xs",
						"text-vscode-descriptionForeground hover:bg-vscode-toolbar-hoverBackground hover:text-vscode-foreground",
						"cursor-pointer transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder",
					)}>
					<Folder className="size-3.5 shrink-0 opacity-85" />
					<span className="min-w-0 truncate">{currentName}</span>
					<ChevronDown className="size-3 shrink-0 opacity-70" />
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				data-testid="project-selector-menu"
				align="start"
				side="top"
				sideOffset={6}
				collisionPadding={8}
				container={portalContainer}
				onOpenAutoFocus={(e) => {
					if (!showSearch) e.preventDefault()
				}}
				onCloseAutoFocus={(e) => e.preventDefault()}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"flex w-[min(18rem,calc(100vw-16px))] flex-col p-0",
				)}>
				{showSearch && (
					<div className="relative shrink-0 border-b border-vscode-dropdown-border p-2">
						<Search className="pointer-events-none absolute left-4 top-1/2 size-3.5 -translate-y-1/2 text-vscode-descriptionForeground opacity-70" />
						<input
							value={searchValue}
							onChange={(e) => setSearchValue(e.target.value)}
							placeholder={t("chat:projectSelector.searchPlaceholder")}
							className="h-7 w-full rounded border border-vscode-input-border bg-vscode-input-background pl-7 pr-6 text-xs text-vscode-input-foreground focus:outline-0"
						/>
						{searchValue && (
							<button
								type="button"
								onClick={() => setSearchValue("")}
								className="absolute right-3 top-1/2 -translate-y-1/2 border-0 bg-transparent p-0.5 text-vscode-descriptionForeground hover:text-vscode-foreground cursor-pointer">
								<X className="size-3" />
							</button>
						)}
					</div>
				)}

				<div className="max-h-[240px] overflow-y-auto p-1">
					{filteredProjects.length === 0 ? (
						<div className="px-2.5 py-2 text-xs text-vscode-descriptionForeground">
							{t("common:ui.no_results")}
						</div>
					) : (
						filteredProjects.map((project) => (
							<button
								key={project.path}
								type="button"
								onClick={() => handleSelectProject(project.path)}
								title={project.path}
								className={cn(
									"flex w-full items-center gap-2 rounded-md border-0 px-2 py-1.5 text-left text-xs cursor-pointer transition-colors",
									project.isCurrent
										? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
										: "bg-transparent text-vscode-foreground hover:bg-vscode-list-hoverBackground",
								)}>
								<Folder className="size-3.5 shrink-0 opacity-85" />
								<span className="min-w-0 flex-1 truncate">{project.name}</span>
								{project.isCurrent && <Check className="size-3.5 shrink-0" />}
							</button>
						))
					)}
				</div>

				<div className="shrink-0 border-t border-vscode-dropdown-border p-1">
					<button
						type="button"
						onClick={handleOpenNewProject}
						className="flex w-full items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-xs text-vscode-foreground hover:bg-vscode-list-hoverBackground cursor-pointer transition-colors">
						<FolderPlus className="size-3.5 shrink-0 opacity-85" />
						<span>{t("chat:projectSelector.openFolder")}</span>
					</button>
				</div>
			</PopoverContent>
		</Popover>
	)
}
