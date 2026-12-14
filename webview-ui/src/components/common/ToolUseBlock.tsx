import { cn } from "@/lib/utils"

export const ToolUseBlock = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
	<div
		className={cn(
			"min-w-0 overflow-hidden rounded-xl border border-vscode-panel-border/70 p-2 cursor-pointer bg-vscode-foreground/[0.02]",
			className,
		)}
		{...props}
	/>
)

export const ToolUseBlockHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
	<div
		className={cn(
			"flex min-w-0 overflow-hidden font-mono items-center select-none text-sm text-vscode-descriptionForeground",
			className,
		)}
		{...props}
	/>
)
