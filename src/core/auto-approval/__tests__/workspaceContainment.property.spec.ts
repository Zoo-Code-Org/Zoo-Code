// npx vitest run core/auto-approval/__tests__/workspaceContainment.property.spec.ts

import path from "path"

import type { ApprovalFileTarget } from "../../../shared/tools"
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
	/** The realpath oracle reports a resolved target outside. */
	realOutside: boolean
	/** The payload carries the native target of the file written. */
	nativeTarget: boolean
	/** The payload carries a target for every file the tool may write. */
	allCandidatesChecked: boolean
	/** The file the tool writes is really outside. */
	writtenOutside: boolean
	allowWrite: boolean
	allowOutsideWrite: boolean
	allowProtected: boolean
	protected: boolean
	patternMatched: boolean
}

/**
 * Every write input. The oracle is sound: when the payload carries the native
 * target and every candidate, the written file is where the oracle says. Otherwise
 * the display path may name another file, so the written file may be outside
 * whatever the oracle reported.
 */
const inputs: Input[] = []
for (let bits = 0; bits < 512; bits++) {
	const at = (bit: number) => (bits & (1 << bit)) !== 0
	const base = {
		lexicalOutside: at(0),
		realOutside: at(1),
		nativeTarget: at(2),
		allCandidatesChecked: at(3),
		allowWrite: at(4),
		allowOutsideWrite: at(5),
		allowProtected: at(6),
		protected: at(7),
		patternMatched: at(8),
	}
	// The fixed write tools name the native target exactly when they name every
	// candidate (`SourceCandidates` in the spec, PR 2816). The gate cannot tell
	// a partial list from a complete one, so a partial list is not an input the
	// code can produce; the sabotage cfg models it instead.
	if (base.nativeTarget !== base.allCandidatesChecked) {
		continue
	}
	const written = base.nativeTarget && base.allCandidatesChecked ? [base.realOutside] : [false, true]
	for (const writtenOutside of written) {
		inputs.push({ ...base, writtenOutside })
	}
}

const label = (input: Input) =>
	[
		`lexical=${input.lexicalOutside}`,
		`real=${input.realOutside}`,
		`native=${input.nativeTarget}`,
		`all=${input.allCandidatesChecked}`,
		`written=${input.writtenOutside}`,
		`write=${input.allowWrite}`,
		`outside=${input.allowOutsideWrite}`,
		`protect=${input.allowProtected}/${input.protected}`,
		`pattern=${input.patternMatched}`,
	].join(" ")

const cases = inputs.map((input) => [label(input), input] as const)

/**
 * One write action under one input. The message names `notes.md`; the action
 * may also write `notes.png` (as `generate_image` appends an extension), which
 * the targets list only when every candidate is checked.
 */
const decide = async (input: Input) => {
	writeOracle(input.realOutside)
	const state: State = {
		...baseState,
		alwaysAllowWrite: input.allowWrite,
		alwaysAllowWriteOutsideWorkspace: input.allowOutsideWrite,
		alwaysAllowWriteProtected: input.allowProtected,
		allowedWriteFiles: input.patternMatched ? ["notes.md"] : [],
	}
	const target = (relativePath: string): ApprovalFileTarget => ({
		absolutePath: path.resolve(CWD, relativePath),
		isOutsideWorkspace: input.lexicalOutside,
	})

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
		fileTargets: input.nativeTarget
			? [target("notes.md"), ...(input.allCandidatesChecked ? [target("notes.png")] : [])]
			: undefined,
	})
}

describe("workspace containment invariants over every write input", () => {
	it.each(cases)(
		"an approved write with a resolved target outside has a pattern or the outside consent (%s)",
		async (_, input) => {
			const result = await decide(input)
			if (result.decision === "approve" && input.realOutside) {
				expect(input.patternMatched || input.allowOutsideWrite).toBe(true)
			}
		},
	)

	it.each(cases)(
		"a write that is inside, with its native target and every candidate resolved, stays approved (%s)",
		async (_, input) => {
			if (
				!input.lexicalOutside &&
				!input.realOutside &&
				input.nativeTarget &&
				input.allCandidatesChecked &&
				input.allowWrite &&
				(!input.protected || input.allowProtected)
			) {
				expect(await decide(input)).toEqual({ decision: "approve" })
			}
		},
	)

	it.each(cases)(
		"an approved write decided without the native target is not an outside write unless covered (%s)",
		async (_, input) => {
			const result = await decide(input)
			if (result.decision === "approve" && !input.nativeTarget && input.writtenOutside) {
				expect(input.patternMatched || input.allowOutsideWrite).toBe(true)
			}
		},
	)

	it.each(cases)(
		"an approved write with a candidate the gate did not resolve is not an outside write unless covered (%s)",
		async (_, input) => {
			const result = await decide(input)
			if (result.decision === "approve" && !input.allCandidatesChecked && input.writtenOutside) {
				expect(input.patternMatched || input.allowOutsideWrite).toBe(true)
			}
		},
	)

	describe("the pattern matcher requires every target to match", () => {
		// `isWriteAllowedByPatterns` matches with `every` across the whole target
		// list (PR 2816 round 2, thread r4797633120). A native-target write
		// carries `notes.md` and `notes.png`, so only a pattern per target
		// approves; a list that misses one candidate asks. Without the approve
		// case, `every` could decay to `some` and the matrix would not notice:
		// its approve invariant only checks that a pattern or consent exists.
		const patternInput: Input = {
			lexicalOutside: true,
			realOutside: true,
			nativeTarget: true,
			allCandidatesChecked: true,
			writtenOutside: true,
			allowWrite: false,
			allowOutsideWrite: false,
			allowProtected: false,
			protected: false,
			patternMatched: true,
		}
		writeOracle(patternInput.realOutside)

		it.each([
			{ name: "a pattern per target approves", files: ["notes.md", "notes.png"], expected: "approve" },
			{ name: "a pattern for one target asks", files: ["notes.md"], expected: "ask" },
		])("with alwaysAllowWrite off and one target outside the workspace, $name", async ({ files, expected }) => {
			const result = await checkAutoApproval({
				state: {
					...baseState,
					alwaysAllowWrite: false,
					alwaysAllowWriteOutsideWorkspace: false,
					// A pattern equal to each target's own absolutePath matches under
					// both platforms' path rules; a bare name or `**/` glob does not
					// match the drive-absolute form `path.resolve` yields on Windows.
					allowedWriteFiles: files.map((file) => path.resolve(CWD, file)),
				},
				cwd: CWD,
				ask: "tool",
				text: JSON.stringify({
					tool: "editedExistingFile",
					path: "notes.md",
					isOutsideWorkspace: true,
					isProtected: false,
				}),
				isProtected: false,
				fileTargets: ["notes.md", "notes.png"].map((file): ApprovalFileTarget => ({
					absolutePath: path.resolve(CWD, file),
					isOutsideWorkspace: true,
				})),
			})

			expect(result.decision).toBe(expected)
		})
	})
})
