import { act, fireEvent, render, screen } from "@testing-library/react"
import { WorktreesView } from "../WorktreesView"
import { vscode } from "@/utils/vscode"
import translations from "@/i18n/locales/en/worktrees.json"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ showWorktreesInHomeScreen: false, setShowWorktreesInHomeScreen: vi.fn() }),
}))
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => translations[key.replace("worktrees:", "") as keyof typeof translations] ?? key,
	}),
}))
vi.mock("../CreateWorktreeModal", () => ({ CreateWorktreeModal: () => null }))
vi.mock("../DeleteWorktreeModal", () => ({ DeleteWorktreeModal: () => null }))

function receive(data: unknown) {
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data }))
	})
}

describe("worktree include draft action", () => {
	beforeEach(() => vi.clearAllMocks())
	afterEach(() => {
		vi.clearAllTimers()
		vi.useRealTimers()
	})

	it("requests an editor command from metadata without waiting for a reply", () => {
		render(<WorktreesView />)
		receive({ type: "worktreeList", worktrees: [], isGitRepo: true })
		receive({ type: "worktreeIncludeStatus", worktreeIncludeStatus: { exists: false, hasGitignore: true } })
		const button = screen.getByRole("button", { name: "Open draft from .gitignore" })
		fireEvent.click(button)
		expect(vscode.postMessage).toHaveBeenCalledWith({ type: "createWorktreeInclude" })
		expect(button).toBeEnabled()
		fireEvent.click(button)
		expect(
			vi.mocked(vscode.postMessage).mock.calls.filter(([message]) => message.type === "createWorktreeInclude"),
		).toHaveLength(2)
		// A draft command is not a saved include file.
		expect(screen.getByText(translations.noIncludeFile)).toBeInTheDocument()
		receive({ type: "worktreeIncludeStatus", worktreeIncludeStatus: { exists: true, hasGitignore: true } })
		expect(screen.getByText(translations.includeFileExists)).toBeInTheDocument()
		expect(screen.queryByRole("button", { name: "Open draft from .gitignore" })).not.toBeInTheDocument()
	})

	it("polls saved include status and stops after unmount", () => {
		vi.useFakeTimers()
		try {
			const { unmount } = render(<WorktreesView />)
			receive({ type: "worktreeList", worktrees: [], isGitRepo: true })
			receive({
				type: "worktreeIncludeStatus",
				worktreeIncludeStatus: { exists: false, hasGitignore: true, gitignoreContent: "dist" },
			})
			vi.mocked(vscode.postMessage).mockClear()
			act(() => vi.advanceTimersByTime(3000))
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "getWorktreeIncludeStatus" })
			receive({ type: "worktreeIncludeStatus", worktreeIncludeStatus: { exists: true, hasGitignore: true } })
			expect(screen.getByText(translations.includeFileExists)).toBeInTheDocument()
			unmount()
			vi.mocked(vscode.postMessage).mockClear()
			act(() => vi.advanceTimersByTime(6000))
			expect(vscode.postMessage).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})
})
