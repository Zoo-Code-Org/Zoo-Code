import { fireEvent, render, screen } from "@/utils/test-utils"

import { PlanCard } from "../PlanCard"
import { ExtraToolBlock } from "../ExtraToolBlock"
import { WidgetCard } from "../WidgetCard"

const postMessageMock = vi.fn()
vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: (...args: unknown[]) => postMessageMock(...args),
	},
}))

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) =>
			options?.action ? `${key}:${String(options.action)}` : String(options?.defaultValue ?? key),
	}),
}))

describe("PlanCard, WidgetCard & ExtraToolBlock", () => {
	it("renders PlanCard with planning phase badge, target mode, preview button, and collapse on answered", () => {
		const { rerender } = render(
			<PlanCard title="Refactor Auth" content="Step 1: Isolate middleware" targetMode="code" isAsk={true} />,
		)

		expect(screen.getByText("Planning")).toBeInTheDocument()
		expect(screen.getByText(/chat:plan\.wantsToPresent: Refactor Auth/)).toBeInTheDocument()
		expect(screen.getByText("code")).toBeInTheDocument()
		expect(screen.getByText(/Step 1: Isolate middleware/)).toBeInTheDocument()

		expect(screen.getByRole("button", { name: "chat:copyAsMarkdown" })).toBeInTheDocument()

		fireEvent.click(screen.getByRole("button", { name: "chat:openInPreview" }))
		expect(postMessageMock).toHaveBeenCalledWith({
			type: "openMarkdownPreview",
			text: "Step 1: Isolate middleware",
		})

		rerender(
			<PlanCard
				title="Refactor Auth"
				content="Step 1: Isolate middleware"
				targetMode="code"
				isAsk={true}
				isAnswered={true}
			/>,
		)
		expect(screen.queryByText(/Step 1: Isolate middleware/)).not.toBeInTheDocument()
	})

	it("renders sandboxed WidgetCard with isolated iframe", () => {
		const { container } = render(<WidgetCard title="Throughput Chart" html="<div>SVG Chart</div>" height={240} />)
		expect(screen.getByText("Throughput Chart")).toBeInTheDocument()
		const iframe = container.querySelector("iframe")
		expect(iframe).not.toBeNull()
		expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts")
		const decodedSrc = decodeURIComponent(iframe?.getAttribute("src") ?? "")
		expect(decodedSrc).toContain("SVG Chart")
		expect(decodedSrc).toContain("overflow-x: hidden")
		expect(decodedSrc).toContain("border-radius: 9999px")
	})

	it("renders loading placeholder while WidgetCard is streaming partial HTML", () => {
		const { container } = render(<WidgetCard title="Live Widget" html="<div>half" isPartial={true} />)
		expect(screen.getByText("chat:extraTools.widgetLoading")).toBeInTheDocument()
		expect(container.querySelector("iframe")).toBeNull()
	})

	it("renders fetchUrl and webSearch compact rows via ExtraToolBlock", () => {
		const { rerender } = render(
			<ExtraToolBlock tool={{ tool: "fetchUrl", url: "https://example.com/docs" }} isAsk={false} />,
		)
		expect(screen.getByText("chat:extraTools.fetchedUrl")).toBeInTheDocument()
		expect(screen.getByText("https://example.com/docs")).toBeInTheDocument()

		rerender(<ExtraToolBlock tool={{ tool: "webSearch", query: "vitest mock" }} isAsk={true} />)
		expect(screen.getByText("chat:extraTools.wantsToSearchWeb")).toBeInTheDocument()
		expect(screen.getByText("vitest mock")).toBeInTheDocument()

		rerender(
			<ExtraToolBlock
				tool={{ tool: "schedule", cronExpression: "*/5 * * * *", prompt: "Check logs" }}
				isAsk={true}
			/>,
		)
		expect(screen.getByText("chat:extraTools.wantsToSchedule")).toBeInTheDocument()
		expect(screen.getByText("*/5 * * * *")).toBeInTheDocument()
		expect(screen.getByText("Check logs")).toBeInTheDocument()

		rerender(
			<ExtraToolBlock
				tool={{ tool: "debugSession", action: "stack_trace", path: "src/app.ts", lineNumber: 42 }}
				isAsk={false}
			/>,
		)
		expect(screen.getByText("chat:extraTools.debugSession:stack_trace")).toBeInTheDocument()
		expect(screen.getByText("src/app.ts:42")).toBeInTheDocument()
	})
})
