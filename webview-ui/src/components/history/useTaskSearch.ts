import { useState, useEffect, useMemo, useCallback } from "react"
import { Fzf } from "fzf"

import { highlightFzfMatch } from "@/utils/highlight"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { vscode } from "@/utils/vscode"

import { getTaskDisplayTitle } from "./types"

type SortOption = "newest" | "oldest" | "mostExpensive" | "mostTokens" | "mostRelevant"

// The History "All" choice lives in the webview's view state, so it survives
// view remounts and window reloads (#2864).
type PersistedHistoryScope = { showAllWorkspaces?: boolean }

const readPersistedShowAllWorkspaces = (): boolean => {
	const state = vscode.getState() as PersistedHistoryScope | undefined
	return state?.showAllWorkspaces === true
}

const persistShowAllWorkspaces = (value: boolean): void => {
	const state = (vscode.getState() as PersistedHistoryScope | undefined) ?? {}
	vscode.setState({ ...state, showAllWorkspaces: value })
}

export const useTaskSearch = () => {
	const { taskHistory, cwd, workspaceRoots } = useExtensionState()
	const [searchQuery, setSearchQuery] = useState("")
	const [sortOption, setSortOption] = useState<SortOption>("newest")
	const [lastNonRelevantSort, setLastNonRelevantSort] = useState<SortOption | null>("newest")
	const [showAllWorkspaces, setShowAllWorkspaces] = useState(readPersistedShowAllWorkspaces)

	const toggleShowAllWorkspaces = useCallback((value: boolean) => {
		setShowAllWorkspaces(value)
		persistShowAllWorkspaces(value)
	}, [])

	useEffect(() => {
		if (searchQuery && sortOption !== "mostRelevant" && !lastNonRelevantSort) {
			setLastNonRelevantSort(sortOption)
			setSortOption("mostRelevant")
		} else if (!searchQuery && sortOption === "mostRelevant" && lastNonRelevantSort) {
			setSortOption(lastNonRelevantSort)
			setLastNonRelevantSort(null)
		}
	}, [searchQuery, sortOption, lastNonRelevantSort])

	const presentableTasks = useMemo(() => {
		let tasks = taskHistory.filter((item) => item.ts && item.task)
		if (!showAllWorkspaces) {
			// "Current" is every root open in this window, so moving the active
			// editor between roots never re-scopes the list (#2864). With no
			// roots posted, match the posted cwd as before.
			const scope = workspaceRoots?.length ? workspaceRoots : [cwd]
			tasks = tasks.filter((item) => item.workspace !== undefined && scope.includes(item.workspace))
		}
		return tasks
	}, [taskHistory, showAllWorkspaces, cwd, workspaceRoots])

	const fzf = useMemo(() => {
		return new Fzf(presentableTasks, {
			selector: (item) => `${getTaskDisplayTitle(item)} ${item.task}`,
		})
	}, [presentableTasks])

	const tasks = useMemo(() => {
		let results = presentableTasks

		if (searchQuery) {
			const searchResults = fzf.find(searchQuery)
			results = searchResults.map((result) => {
				const positions = Array.from(result.positions)
				const displayTitle = getTaskDisplayTitle(result.item)
				const taskEndIndex = displayTitle.length

				return {
					...result.item,
					highlight: highlightFzfMatch(
						displayTitle,
						positions.filter((p) => p < taskEndIndex),
					),
					workspace: result.item.workspace,
				}
			})
		}

		// Then sort the results
		return [...results].sort((a, b) => {
			switch (sortOption) {
				case "oldest":
					return (a.ts || 0) - (b.ts || 0)
				case "mostExpensive":
					return (b.totalCost || 0) - (a.totalCost || 0)
				case "mostTokens":
					const aTokens = (a.tokensIn || 0) + (a.tokensOut || 0) + (a.cacheWrites || 0) + (a.cacheReads || 0)
					const bTokens = (b.tokensIn || 0) + (b.tokensOut || 0) + (b.cacheWrites || 0) + (b.cacheReads || 0)
					return bTokens - aTokens
				case "mostRelevant":
					// Keep fuse order if searching, otherwise sort by newest
					return searchQuery ? 0 : (b.ts || 0) - (a.ts || 0)
				case "newest":
				default:
					return (b.ts || 0) - (a.ts || 0)
			}
		})
	}, [presentableTasks, searchQuery, fzf, sortOption])

	return {
		tasks,
		searchQuery,
		setSearchQuery,
		sortOption,
		setSortOption,
		lastNonRelevantSort,
		setLastNonRelevantSort,
		showAllWorkspaces,
		setShowAllWorkspaces: toggleShowAllWorkspaces,
	}
}
