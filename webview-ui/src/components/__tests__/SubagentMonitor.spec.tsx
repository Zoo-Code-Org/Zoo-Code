import { act, fireEvent, render, screen } from "@testing-library/react"
import { vscode } from "../../utils/vscode"
import { SubagentMonitor } from "../SubagentMonitor"

vi.mock("../../utils/vscode", () => ({ vscode: { postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() } }))

beforeEach(() => {
	vi.clearAllMocks()
})

it("requests snapshots on reopen and stops the selected live agent", () => {
	const first = render(<SubagentMonitor />)
	const update = (state: string) =>
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "subagentSnapshot",
						agents: [
							{
								id: "target",
								parent: "owner",
								state,
								title: "Review",
								activity: "read_file",
								tokens: 10,
								output: "<b>plain</b>",
							},
						],
					},
				}),
			)
		})
	update("queued")
	first.unmount()
	expect(vscode.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "stopSubagent" }))
	render(<SubagentMonitor />)
	expect(vscode.postMessage).toHaveBeenCalledTimes(2)
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "subagentMonitorReady" })
	update("running")
	expect(screen.getByText("<b>plain</b>")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Stop" }))
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "stopSubagent", text: "target" })
	update("stopping")
	expect(screen.queryByRole("button", { name: "Stop" })).toBeNull()
	update("cancelled")
	expect(screen.getByRole("status")).toHaveTextContent("Cancelled")
})

it("follows a queued run when output starts until the user scrolls up", () => {
	render(<SubagentMonitor />)
	const update = (state: string, output: string) =>
		act(() => {
			const agents = [{ id: "one", parent: "parent", title: "Review", state, output, activity: "", tokens: 0 }]
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update("queued", "")
	const panel = screen.getByText("Waiting for an available slot.").parentElement!
	Object.defineProperties(panel, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } })
	panel.scrollTop = 0
	update("running", "first")
	expect(panel.scrollTop).toBe(500)
	panel.scrollTop = 100
	fireEvent.scroll(panel)
	update("running", "second")
	expect(panel.scrollTop).toBe(100)
	fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }))
	expect(panel.scrollTop).toBe(500)
})

it("shows only one answer and keeps the selected run across updates", () => {
	render(<SubagentMonitor />)
	const update = (secondState: string) =>
		act(() => {
			const agents = [
				{ id: "one", title: "Alpha", output: "First answer", state: "running" },
				{ id: "two", title: "Beta", output: "Second answer", state: secondState },
				{ id: "three", title: "Gamma", output: "Third answer", state: "queued" },
			].map((agent) => ({ ...agent, parent: "parent", activity: "", tokens: 0 }))
			window.dispatchEvent(new MessageEvent("message", { data: { type: "subagentSnapshot", agents } }))
		})
	update("running")
	expect(screen.getByText("First answer")).toBeInTheDocument()
	expect(screen.queryByText("Second answer")).toBeNull()
	fireEvent.click(screen.getByRole("button", { name: /Beta/ }))
	fireEvent.click(screen.getByRole("button", { name: "Stop" }))
	expect(vscode.postMessage).toHaveBeenLastCalledWith({ type: "stopSubagent", text: "two" })
	update("succeeded")
	expect(screen.getByText("Second answer")).toBeInTheDocument()
	expect(vscode.setState).toHaveBeenLastCalledWith("two")
	expect(screen.queryByText("First answer")).toBeNull()
	fireEvent.click(screen.getByRole("button", { name: "Active 2" }))
	expect(screen.queryByText("Beta")).toBeNull()
	expect(screen.getByText("First answer")).toBeInTheDocument()
	fireEvent.click(screen.getByRole("button", { name: "Finished 1" }))
	expect(screen.getByText("Second answer")).toBeInTheDocument()
})
