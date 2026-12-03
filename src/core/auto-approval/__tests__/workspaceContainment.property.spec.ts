// npx vitest run core/auto-approval/__tests__/workspaceContainment.property.spec.ts

import { checkAutoApproval } from ".."
import { CWD, baseState, type State } from "./fixtures"

/**
 * The realpath oracle stands in for the filesystem: the spec sets its answer
 * for one check. A `globalThis` slot gives the hoisted mock factory and the
 * test body the same object.
 */
type Oracle = { realOutside: boolean }
const oracleSlot = "__zooWorkspaceContainmentOracle__"
Reflect.set(globalThis, oracleSlot, { realOutside: false })
const readOracle = (): Oracle => Reflect.get(globalThis, oracleSlot) as Oracle
const writeOracle = (realOutside: boolean) => Reflect.set(globalThis, oracleSlot, { realOutside })

vi.mock("../../../utils/pathUtils", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../utils/pathUtils")>()),
	isRealPathOutsideWorkspace: vi.fn(async () => readOracle().realOutside),
}))

type Input = {
	lexicalOutside: boolean
	realOutside: boolean
	allowWrite: boolean
	allowOutsideWrite: boolean
	allowProtected: boolean
	protected: boolean
	patternMatched: boolean
}

const inputs: Input[] = []
for (let bits = 0; bits < 128; bits++) {
	const at = (bit: number) => (bits & (1 << bit)) !== 0
	inputs.push({
		lexicalOutside: at(0),
		realOutside: at(1),
		allowWrite: at(2),
		allowOutsideWrite: at(3),
		allowProtected: at(4),
		protected: at(5),
		patternMatched: at(6),
	})
}

const label = (input: Input) =>
	[
		`lexical=${input.lexicalOutside}`,
		`real=${input.realOutside}`,
		`write=${input.allowWrite}`,
		`outside=${input.allowOutsideWrite}`,
		`protect=${input.allowProtected}/${input.protected}`,
		`pattern=${input.patternMatched}`,
	].join(" ")

/** One write action under one input. The payload carries the lexical flag, as a tool sends it. */
const decide = async (input: Input) => {
	writeOracle(input.realOutside)
	const state: State = {
		...baseState,
		alwaysAllowWrite: input.allowWrite,
		alwaysAllowWriteOutsideWorkspace: input.allowOutsideWrite,
		alwaysAllowWriteProtected: input.allowProtected,
		allowedWriteFiles: input.patternMatched ? ["notes.md"] : [],
	}
	return checkAutoApproval({
		state,
		cwd: CWD,
		ask: "tool",
		text: JSON.stringify({
			tool: "newFileCreated",
			path: "notes.md",
			isOutsideWorkspace: input.lexicalOutside,
			isProtected: input.protected,
		}),
		isProtected: input.protected,
	})
}

describe("workspace containment invariants over every write input", () => {
	it.each(inputs.map((input) => [label(input), input] as const))(
		"an approved write with a real target outside has a pattern or the outside consent (%s)",
		async (_, input) => {
			const result = await decide(input)
			if (result.decision === "approve" && input.realOutside) {
				expect(input.patternMatched || input.allowOutsideWrite).toBe(true)
			}
		},
	)

	it.each(inputs.map((input) => [label(input), input] as const))(
		"a write that is lexically and really inside stays approved (%s)",
		async (_, input) => {
			if (
				!input.lexicalOutside &&
				!input.realOutside &&
				input.allowWrite &&
				(!input.protected || input.allowProtected)
			) {
				expect(await decide(input)).toEqual({ decision: "approve" })
			}
		},
	)
})
