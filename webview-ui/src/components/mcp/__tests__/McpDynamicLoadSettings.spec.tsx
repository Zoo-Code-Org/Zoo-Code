import { useState } from "react"

import {
	DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS,
	DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD,
	resolveMcpDynamicLoadSettings,
} from "@roo-code/types"

import { fireEvent, render, screen } from "@/utils/test-utils"

import {
	McpDynamicLoadSettings,
	parseMcpDynamicLoadInput,
	type McpDynamicLoadKey,
	type McpDynamicLoadValues,
} from "../McpDynamicLoadSettings"

vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key }),
}))

const settings = [
	{ key: "mcp.dynamicLoad.threshold", name: "threshold", fallback: DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD },
	{ key: "mcp.dynamicLoad.initialK", name: "initialK", fallback: DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K },
	{ key: "mcp.dynamicLoad.searchTurns", name: "searchTurns", fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS },
	{ key: "mcp.dynamicLoad.searchK", name: "searchK", fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K },
] as const

function resolveOne(key: McpDynamicLoadKey, value: unknown): number {
	return resolveMcpDynamicLoadSettings({ [key]: value })[key]
}

const texts = [
	"",
	" ",
	"abc",
	"1.5",
	"-0",
	"1e1",
	"Infinity",
	...Array.from({ length: 64 }, (_, index) => String(index - 2)),
]

describe("parseMcpDynamicLoadInput", () => {
	// Spec: McpDynamicLoadSettings. The panel accepts a typed value if and only if the runtime keeps it.
	it.each(settings)("accepts exactly the $name values that the runtime keeps", ({ key, fallback }) => {
		for (const text of texts) {
			const accepted = parseMcpDynamicLoadInput(key, text)
			const integer = /^-?\d+$/.test(text) ? Number(text) : undefined
			if (accepted !== undefined) {
				expect(resolveOne(key, accepted)).toBe(accepted)
			} else if (integer !== undefined) {
				expect(resolveOne(key, integer)).toBe(fallback)
				expect(integer).not.toBe(fallback)
			}
		}
	})
})

function Harness({ initial, onSet }: { initial: McpDynamicLoadValues; onSet: (key: McpDynamicLoadKey) => void }) {
	const [values, setValues] = useState(initial)
	return (
		<McpDynamicLoadSettings
			values={values}
			setValue={(key, value) => {
				onSet(key)
				setValues((previous) => ({ ...previous, [key]: value }))
			}}
		/>
	)
}

describe("McpDynamicLoadSettings", () => {
	it("shows the shared default for each unset setting", () => {
		render(<Harness initial={{}} onSet={vi.fn()} />)

		for (const { name, fallback } of settings) {
			expect(screen.getByTestId(`mcp-dynamic-load-${name}`)).toHaveValue(fallback)
			expect(screen.getByText(`mcp:dynamicLoad.${name}.label`)).toBeInTheDocument()
		}
	})

	it("names each input by its label", () => {
		render(<Harness initial={{}} onSet={vi.fn()} />)

		for (const { name } of settings) {
			expect(screen.getByLabelText(`mcp:dynamicLoad.${name}.label`)).toBe(
				screen.getByTestId(`mcp-dynamic-load-${name}`),
			)
		}
	})

	// vitest.setup.ts stubs HTMLElement.focus, so the test sends the focus event that Tab gives.
	it.each(settings)("opens the $name help when its trigger gets keyboard focus", async ({ name }) => {
		render(<Harness initial={{}} onSet={vi.fn()} />)
		const trigger = screen.getByRole("button", { name: `mcp:dynamicLoad.${name}.tooltip` })
		expect(trigger.tabIndex).toBe(0)

		fireEvent.focus(trigger)

		expect(await screen.findByRole("tooltip")).toHaveTextContent(`mcp:dynamicLoad.${name}.tooltip`)
	})

	it("accepts the searchTurns kill-switch value 0", () => {
		const onSet = vi.fn()
		render(<Harness initial={{ "mcp.dynamicLoad.searchTurns": 7 }} onSet={onSet} />)

		fireEvent.change(screen.getByTestId("mcp-dynamic-load-searchTurns"), { target: { value: "0" } })

		expect(onSet).toHaveBeenCalledWith("mcp.dynamicLoad.searchTurns")
		expect(screen.getByTestId("mcp-dynamic-load-searchTurns")).toHaveValue(0)
	})

	// Spec assumption: React restores a controlled input after a rejected edit, so the shown value is the cached value.
	it.each([
		["initialK", "0"],
		["searchK", "-1"],
		["threshold", ""],
		["searchTurns", "1.5"],
	] as const)("rejects %s %j and keeps showing the cached value", (name, text) => {
		const onSet = vi.fn()
		render(<Harness initial={{ [`mcp.dynamicLoad.${name}`]: 5 }} onSet={onSet} />)
		const input = screen.getByTestId(`mcp-dynamic-load-${name}`)

		fireEvent.change(input, { target: { value: text } })

		expect(onSet).not.toHaveBeenCalled()
		expect(input).toHaveValue(5)
	})
})
