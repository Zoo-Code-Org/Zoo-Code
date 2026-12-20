import React from "react"
import type { HistoryItem, McpServer, ProviderSettings } from "@roo-code/types"

export interface ChatRowStaticContextType {
	mcpServers: McpServer[]
	alwaysAllowMcp?: boolean
	currentCheckpoint?: string
	apiConfiguration: ProviderSettings
	currentTaskItem?: HistoryItem
	enableCheckpoints?: boolean
	cwd?: string
	timeFormat: "auto" | "12h" | "24h"
	dateFormat: "auto" | "mdy" | "dmy" | "ymd"
}

export const ChatRowStaticContext = React.createContext<ChatRowStaticContextType | undefined>(undefined)
