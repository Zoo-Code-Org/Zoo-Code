import { act, fireEvent, render, screen } from "@testing-library/react"
import { CreateWorktreeModal } from "../CreateWorktreeModal"
import { DeleteWorktreeModal } from "../DeleteWorktreeModal"
import { vscode } from "@/utils/vscode"
import translations from "@/i18n/locales/en/worktrees.json"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => translations[key.replace("worktrees:", "") as keyof typeof translations] ?? key,
	}),
}))

function receive(data: unknown) {
	act(() => window.dispatchEvent(new MessageEvent("message", { data })))
}

describe("draft responses do not finish pending worktree operations", () => {
	beforeEach(() => vi.clearAllMocks())

	it.each(["create", "delete"] as const)("keeps %s pending after draft success or failure", (operation) => {
		const onClose = vi.fn()
		const onSuccess = vi.fn()
		if (operation === "create") {
			render(<CreateWorktreeModal open onClose={onClose} onSuccess={onSuccess} />)
			receive({ type: "worktreeDefaults", suggestedBranch: "feature", suggestedPath: "/repo-feature" })
			receive({ type: "branchList", currentBranch: "main", localBranches: ["main"], remoteBranches: [] })
		} else {
			render(
				<DeleteWorktreeModal
					open
					onClose={onClose}
					onSuccess={onSuccess}
					worktree={{
						path: "/repo-feature",
						branch: "feature",
						commitHash: "abc",
						isCurrent: false,
						isBare: false,
						isDetached: false,
						isLocked: false,
					}}
				/>,
			)
		}
		fireEvent.click(screen.getByRole("button", { name: operation === "create" ? "Create" : "Delete" }))
		expect(vscode.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: `${operation}Worktree` }))
		const pending = screen.getByRole("button", { name: operation === "create" ? "Creating..." : "Deleting..." })
		expect(pending).toBeDisabled()
		for (const success of [false, true]) {
			receive({ type: "worktreeIncludeDraftResult", success, text: "draft result" })
			expect(pending).toBeDisabled()
			expect(onClose).not.toHaveBeenCalled()
			expect(onSuccess).not.toHaveBeenCalled()
			expect(screen.queryByText("draft result")).not.toBeInTheDocument()
		}
		// The existing operation channel must still complete its own operation.
		receive({ type: "worktreeResult", success: true })
		expect(onSuccess).toHaveBeenCalledTimes(1)
		expect(onClose).toHaveBeenCalledTimes(1)
	})
})
