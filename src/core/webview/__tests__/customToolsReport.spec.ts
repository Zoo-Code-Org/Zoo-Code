import type { ClineProvider } from "../ClineProvider"
import { postCustomToolsResult } from "../customToolsReport"

const refresh = (error?: string) => ({ error, onlyIfChanged: false })
const taskLoad = (error?: string) => ({ error, onlyIfChanged: true })

it.each([
	{
		name: "a task load clears an error shown by refresh",
		posts: [refresh("E"), taskLoad()],
		shown: ["E", undefined],
	},
	{
		name: "a task load reports an error again after refresh cleared it",
		posts: [taskLoad("E"), refresh(), taskLoad("E")],
		shown: ["E", undefined, "E"],
	},
	{ name: "a task load skips the error already shown", posts: [refresh("E"), taskLoad("E")], shown: ["E"] },
	{ name: "a task load skips the first success", posts: [taskLoad()], shown: [] },
	{ name: "refresh always posts", posts: [refresh(), refresh()], shown: [undefined, undefined] },
])("$name", async ({ posts, shown }) => {
	const postMessageToWebview = vi.fn()
	// The double provides only postMessageToWebview, the one member the helper calls.
	const provider = { postMessageToWebview } as unknown as ClineProvider
	const tools = [{ name: "available", description: "Available tool" }]
	for (const { error, onlyIfChanged } of posts) {
		await postCustomToolsResult(provider, tools, error, { onlyIfChanged })
	}
	expect(postMessageToWebview.mock.calls).toEqual(shown.map((error) => [{ type: "customToolsResult", tools, error }]))
})
