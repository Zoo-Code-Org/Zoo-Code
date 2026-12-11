import { vi } from "vitest"

import { NativeToolCallParser } from "../NativeToolCallParser"

describe("NativeToolCallParser - ask_followup_question legacy XML recovery", () => {
	// The follow_up payload from issue 1034: the model emits the old XML
	// tool-call form inside the question string and sends no follow_up field.
	const issueQuestion =
		"Should we use the config file or environment variables?</question>\n" +
		'<follow_up>[{"mode": null, "text": "Alternative 1."}, {"mode": null, "text": "Alternative 2."}]</follow_up>\n' +
		"</invoke>"

	const makeToolCall = (args: Record<string, unknown>) => ({
		id: "toolu_123",
		name: "ask_followup_question" as const,
		arguments: JSON.stringify(args),
	})

	const nativeArgsOf = (args: Record<string, unknown>): { question: unknown; follow_up: unknown } | null => {
		const result = NativeToolCallParser.parseToolCall(makeToolCall(args))
		if (result?.type !== "tool_use") {
			return null
		}
		return result.nativeArgs as { question: unknown; follow_up: unknown }
	}

	it("recovers follow_up from XML markup when the follow_up field is absent (issue 1034)", () => {
		const nativeArgs = nativeArgsOf({ question: issueQuestion })

		expect(nativeArgs).not.toBeNull()
		expect(Array.isArray(nativeArgs?.follow_up)).toBe(true)
		expect(nativeArgs?.follow_up).toEqual([
			{ mode: null, text: "Alternative 1." },
			{ mode: null, text: "Alternative 2." },
		])
	})

	it("recovers follow_up from XML markup when the follow_up field is null", () => {
		const nativeArgs = nativeArgsOf({ question: issueQuestion, follow_up: null })

		expect(nativeArgs).not.toBeNull()
		expect(Array.isArray(nativeArgs?.follow_up)).toBe(true)
		expect(nativeArgs?.follow_up).toEqual([
			{ mode: null, text: "Alternative 1." },
			{ mode: null, text: "Alternative 2." },
		])
	})

	it('recovers follow_up from the <parameter name="follow_up"> form', () => {
		const question =
			'Which database do you prefer?\n<parameter name="follow_up">[{"text": "Postgres"}, {"text": "SQLite"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(Array.isArray(nativeArgs?.follow_up)).toBe(true)
		expect(nativeArgs?.follow_up).toEqual([{ text: "Postgres" }, { text: "SQLite" }])
	})

	it("recovers follow_up when a closing tag sits inside a JSON string (follow_up form)", () => {
		// The first closing tag is payload content, not the boundary. The
		// truncated candidate fails to parse, so the recovery must move on
		// to the real closing tag (review thread 4658157957).
		const question = 'Q?<follow_up>[{"text":"Use </follow_up>"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Use </follow_up>" }])
		expect(nativeArgs?.question).toBe("Q?")
	})

	it("recovers follow_up when a closing tag sits inside a JSON string (parameter form)", () => {
		const question = 'Q?<parameter name="follow_up">[{"text":"Use </parameter>"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Use </parameter>" }])
		expect(nativeArgs?.question).toBe("Q?")
	})

	it("selects the enclosing parameter wrapper before a follow_up tag inside its payload", () => {
		// The first <follow_up> match sits inside the parameter payload's
		// JSON string. The enclosing parameter block opens earlier in the
		// source and must be recovered instead (review thread 4658490177).
		const question = 'Q?<parameter name="follow_up">[{"text":"Use <follow_up>[]</follow_up>"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Use <follow_up>[]</follow_up>" }])
		expect(nativeArgs?.question).toBe("Q?")
	})

	it("selects the enclosing follow_up wrapper before a parameter tag inside its payload", () => {
		// Symmetric case: the parameter-style tag sits inside the follow_up
		// payload's JSON string. The enclosing follow_up block opens first.
		// The nested attribute uses single quotes: the parser's opener
		// matches name= only when a quote follows directly, so escaped
		// double quotes stay prose and the test would lose its second
		// candidate (review thread 4853594664).
		const question = 'Q?<follow_up>[{"text":"Use <parameter name=\'follow_up\'>[]</parameter>"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Use <parameter name='follow_up'>[]</parameter>" }])
		expect(nativeArgs?.question).toBe("Q?")
	})

	it("keeps an explicit follow_up array and leaves its question untouched", () => {
		const nativeArgs = nativeArgsOf({
			question: issueQuestion,
			follow_up: [{ text: "Explicit option." }],
		})

		// A present follow_up must win: the XML markup in the question is
		// not recovered and not stripped.
		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Explicit option." }])
		expect(nativeArgs?.question).toBe(issueQuestion)
	})

	it("keeps an explicit follow_up value of any type and leaves its question untouched", () => {
		const nativeArgs = nativeArgsOf({
			question: issueQuestion,
			follow_up: "not-an-array",
		})

		// Present-but-not-an-array forwards the raw value so the tool can
		// report a precise schema error; recovery must not run.
		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toBe("not-an-array")
		expect(nativeArgs?.question).toBe(issueQuestion)
	})

	it("rejects the tool call when no question and no follow_up are sent", () => {
		const result = NativeToolCallParser.parseToolCall(makeToolCall({}))

		expect(result).toBeNull()
	})

	it("forwards a null question with a null follow_up to the tool (review thread 4853594720)", () => {
		// Recovery must not run on a null question: the position scan
		// dereferences it, and the thrown error drops the whole call.
		// The forwarding check still builds the tool call, so the tool
		// reports the missing question field as before.
		const nativeArgs = nativeArgsOf({ question: null, follow_up: null })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.question).toBeNull()
		expect(nativeArgs?.follow_up).toBeNull()
	})

	it("returns the tool call with a null follow_up when recovery finds no wrapper (review thread 4853594727)", () => {
		// A string question with a null follow_up and no legacy markup:
		// recovery fails, the branch on its result stays entered only on
		// success, and the null follow_up still forwards so the tool can
		// report the schema error. Pins the failed-recovery branch
		// against the forced-true mutant.
		const nativeArgs = nativeArgsOf({ question: "Q?", follow_up: null })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.question).toBe("Q?")
		expect(nativeArgs?.follow_up).toBeNull()
	})

	it("marks a recovered legacy XML tool call with usedLegacyFormat", () => {
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question: issueQuestion }))

		expect(result?.type).toBe("tool_use")
		if (result?.type === "tool_use") {
			expect(result.usedLegacyFormat).toBe(true)
		}
	})

	it("keeps an explicit follow_up array and does not touch a plain question", () => {
		const nativeArgs = nativeArgsOf({
			question: "Which database do you prefer?",
			follow_up: [{ text: "Postgres" }],
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Postgres" }])
		expect(nativeArgs?.question).toBe("Which database do you prefer?")
	})

	it("shows a question with no XML markup after recovery", () => {
		const nativeArgs = nativeArgsOf({ question: issueQuestion })

		expect(nativeArgs?.question).toBe("Should we use the config file or environment variables?")
		expect(String(nativeArgs?.question)).not.toMatch(/<[/]?(question|follow_up|invoke|parameter)/)
	})

	it("strips open and attribute-carrying legacy tags from the recovered question", () => {
		// The full legacy emit: invoke wrapper plus a sibling question
		// parameter. Everything but the question text must be removed.
		const question =
			'<invoke name="ask_followup_question"><parameter name="question">Config file or environment variables?</parameter>' +
			'<parameter name="follow_up">[{"text": "Option A."}, {"text": "Option B."}]</parameter></invoke>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "Option A." }, { text: "Option B." }])
		expect(nativeArgs?.question).toBe("Config file or environment variables?")
	})

	it("removes an opening <question> tag from the recovered question", () => {
		const question = '<question>Config or env?</question><follow_up>[{"text": "A"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs?.question).toBe("Config or env?")
		expect(String(nativeArgs?.question)).not.toMatch(/<[/]?question>/)
	})

	it("accepts extra whitespace after the parameter tag", () => {
		const question = 'Q?\n<parameter  name="follow_up">[{"text": "A"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	it("accepts a single-quoted follow_up attribute", () => {
		const question = 'Q?\n<parameter name=\'follow_up\'>[{"text": "A"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	it("tolerates non-JSON whitespace padding around the payload", () => {
		// Form feed is whitespace for String.prototype.trim but not for
		// JSON.parse; the payload trim must run before parsing.
		const question = '\f<follow_up>\f[{"text": "A"}]\f</follow_up>\f'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	it("strips double-spaced legacy wrapper tags from the recovered question", () => {
		// The cleanup must also remove wrapper tags whose attribute is
		// separated from the tag name by more than one whitespace.
		const question =
			'<invoke  name="ask_followup_question"><parameter  name="question">Config or env?</parameter>' +
			'<parameter  name="follow_up">[{"text": "A."}]</parameter></invoke>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs?.follow_up).toEqual([{ text: "A." }])
		expect(nativeArgs?.question).toBe("Config or env?")
		expect(String(nativeArgs?.question)).not.toMatch(/<[/]?(question|follow_up|invoke|parameter)/)
	})

	it("recovers follow_up when an escaped quote precedes an in-string closing tag", () => {
		// The escaped quotes keep the JSON string open across the closing
		// tag, so only the final closing candidate parses (review thread
		// 4658157957).
		const question = 'Q?<follow_up>[{"text":"Say \\"hi\\" </follow_up>"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: 'Say "hi" </follow_up>' }])
		expect(nativeArgs?.question).toBe("Q?")
	})

	it("rejects the tool call when the XML payload does not parse", () => {
		const question = "Pick one:</question>\n<follow_up>not-json</follow_up>\n</invoke>"
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		// An unparseable payload cannot be recovered. Keep the old reject.
		expect(result).toBeNull()
	})

	it("does not recover a wrapper nested inside a bounded malformed payload (review thread 4853594703)", () => {
		// The outer wrapper holds a malformed JSON payload that the scan
		// bounds: a completion exists, the parse fails. The nested
		// opening inside it is content of that payload, not a wrapper,
		// so nothing recovers and the tool reports the missing follow_up.
		const question = 'Q?<follow_up>{"text":"Use <follow_up>[{"text":"A"}]</follow_up>"}</follow_up>'
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		expect(result).toBeNull()
	})

	it("still recovers a standalone wrapper that follows a bounded malformed payload (review thread 4853594703)", () => {
		// The malformed span excludes only openings inside it. A wrapper
		// after the malformed payload still recovers, and the malformed
		// payload's markup survives verbatim in the shown question.
		const question =
			'Q?<follow_up>{"text":"Use <follow_up>[{"text":"A"}]</follow_up>"}</follow_up> then <follow_up>[{"text":"B"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "B" }])
		expect(nativeArgs?.question).toBe(
			'Q?<follow_up>{"text":"Use <follow_up>[{"text":"A"}]</follow_up>"}</follow_up> then',
		)
	})

	it("rejects the tool call when the XML payload is not an array", () => {
		const question = 'Pick one:</question>\n<follow_up>{"text": "A"}</follow_up>\n</invoke>'
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		expect(result).toBeNull()
	})

	it("rejects the tool call when no closing candidate parses to an array", () => {
		// Every closing-tag candidate yields a payload that either fails
		// to parse or is not an array. Rejection must be retained.
		const question = 'Q?<follow_up>{"text":"</follow_up>"}</follow_up>'
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		expect(result).toBeNull()
	})

	it("rejects the tool call when the follow_up wrapper is never closed", () => {
		const question = "Q?<follow_up>[1,2]x"
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		expect(result).toBeNull()
	})

	it("rejects recovery when the enclosing payload is a non-array JSON object containing nested wrapper tags (review 4661230351)", () => {
		const nativeArgs = nativeArgsOf({
			question: 'Q?<parameter name="follow_up">{"text":"Use <follow_up>[]</follow_up>"}</parameter>',
		})

		// The nested <follow_up>[]</follow_up> is string content of the
		// enclosing object payload — not a recoverable wrapper.
		expect(nativeArgs).toBeNull()
	})

	it("recovers a standalone array wrapper that follows a rejected non-array payload (review 4661230351)", () => {
		const nativeArgs = nativeArgsOf({
			question:
				'Q?<parameter name="follow_up">{"text":"nope"}</parameter> then <follow_up>[ { "text": "A" } ]</follow_up>',
		})

		// The standalone array wrapper lives outside the rejected span, so
		// it still recovers.
		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	it("removes the selected block by position when a rejected payload holds an identical copy (review 4801280585)", () => {
		// The nested copy of `<follow_up>[]</follow_up>` inside the rejected
		// object payload occurs first in the source. A removal by first
		// identical match would delete that copy and leave the selected
		// standalone block behind (review thread 4801280585).
		const nativeArgs = nativeArgsOf({
			question: 'Q?<follow_up>{"a":"<follow_up>[]</follow_up>"}</follow_up> and <follow_up>[]</follow_up>',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([])
		// The earlier text survives intact and only the selected block is
		// removed.
		expect(nativeArgs?.question).toBe('Q?<follow_up>{"a":"<follow_up>[]</follow_up>"}</follow_up> and')
	})

	it("keeps rejected-payload wrapper tags during cleanup (review 4848117269)", () => {
		// The rejected outer payload holds a parameter-form wrapper whose
		// tags are string content: cleanup must not touch them, only the
		// selected standalone block leaves the question.
		const nativeArgs = nativeArgsOf({
			question:
				"Q?<follow_up>{\"a\":\"<parameter name='follow_up'>[]</parameter>\"}</follow_up> and <parameter name='follow_up'>[]</parameter>",
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([])
		expect(nativeArgs?.question).toBe(
			'Q?<follow_up>{"a":"<parameter name=\'follow_up\'>[]</parameter>"}</follow_up> and',
		)
	})

	it("recovers follow_up when a literal opening tag precedes the real block (review 4658490181)", () => {
		// The first <follow_up> match is a prose mention with no payload:
		// recovery must move past it to the real opening tag instead of
		// rejecting a recoverable tool call.
		const question = 'Q? Use <follow_up> tags. <follow_up>[{"text":"A"}]</follow_up>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
		expect(nativeArgs?.question).toBe("Q? Use <follow_up> tags.")
	})

	it("recovers the real block after a dead opening tag of the parameter form", () => {
		const question =
			'Q? See <parameter name="follow_up"> here. <parameter name="follow_up">[{"text":"A"}]</parameter>'
		const nativeArgs = nativeArgsOf({ question })

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
		expect(nativeArgs?.question).not.toContain("[{")
	})

	it("recovers a same-form wrapper after a rejected non-array payload of that form", () => {
		// The rejected first wrapper breaks the closing-tag scan mid-loop;
		// the shared close regex must restart for the second wrapper.
		const nativeArgs = nativeArgsOf({
			question:
				'Q?<parameter name="follow_up">{"text":"nope"}</parameter><parameter name="follow_up">[{"text":"A"}]</parameter>',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	// Property test from the spec invariant NoMissingFollowUpWhenRecoverable:
	// every recoverable payload (XML block with a parseable JSON array) reaches
	// the tool with a present follow_up, and the shown question holds no XML.
	it("property: every recoverable payload reaches the tool clean", () => {
		const payloads = [
			'[ { "text": "A" } ]',
			'[{"mode": null, "text": "Alternative 1."}]',
			'[{ "text": "A </follow_up> B" }]',
			'[{ "text": "A </parameter> B" }]',
			'[{"text": "A"}, {"text": "B"}, {"text": "C"}]',
		]
		const wrappers = [
			(p: string) => `Q?</question>\n<follow_up>${p}</follow_up>\n</invoke>`,
			(p: string) => `Q?\n<parameter name="follow_up">${p}</parameter>`,
		]
		// Dead-open layer (review thread 4658490181): a literal opening tag
		// of the wrapper form in the prose must not stop recovery. The
		// mention itself stays in the question, so the no-XML check applies
		// only to the plain layer.
		const prefixes = [
			{ make: (q: string) => q, xmlMustBeGone: true },
			{ make: (q: string) => `Q? Use <follow_up> tags. ${q}`, xmlMustBeGone: false },
		]

		for (const payload of payloads) {
			for (const wrap of wrappers) {
				for (const prefix of prefixes) {
					for (const followUp of [undefined, null]) {
						const args: Record<string, unknown> = { question: prefix.make(wrap(payload)) }
						if (followUp !== undefined) {
							args.follow_up = followUp
						}

						const nativeArgs = nativeArgsOf(args)

						expect(nativeArgs).not.toBeNull()
						// Full-output check: the recovered array equals the payload
						// exactly (review thread 4661230345) — no truncation or [].
						expect(nativeArgs?.follow_up).toEqual(JSON.parse(payload))
						if (prefix.xmlMustBeGone) {
							expect(String(nativeArgs?.question)).not.toMatch(
								/<[/]?(question|follow_up|invoke|parameter)/,
							)
						}
					}
				}
			}
		}
	})

	// Property test from the spec invariant NoXmlInShownQuestion with the
	// `dup` input rule (review thread 4801280585): a rejected non-array
	// payload that carries a string-identical copy of the selected block
	// must not change which block is removed — the selected block leaves the
	// question, the copy inside the rejected payload stays intact.
	// Quote-free payloads only: a string-identical copy inside a valid JSON
	// object payload cannot carry escaped quotes, so the domain is the
	// quote-free arrays.
	it("property: an identical copy inside a rejected payload does not change the removal", () => {
		const dupPayloads = ["[]", "[1,2]", "[true, null]"]
		// Both wrapper forms: the selected block's form must not change
		// which copy is removed nor how cleanup treats the rejected spans.
		const dupBlocks = [
			(payload: string) => `<follow_up>${payload}</follow_up>`,
			(payload: string) => `<parameter name='follow_up'>${payload}</parameter>`,
		]

		for (const makeBlock of dupBlocks) {
			for (const payload of dupPayloads) {
				const block = makeBlock(payload)
				const question = `Q?<follow_up>{"a":"${block}"}</follow_up> and ${block}`
				const nativeArgs = nativeArgsOf({ question })

				expect(nativeArgs).not.toBeNull()
				expect(nativeArgs?.follow_up).toEqual(JSON.parse(payload))
				// The shown question keeps the rejected payload's copy
				// intact and no longer holds the selected standalone block.
				expect(nativeArgs?.question).toBe(`Q?<follow_up>{"a":"${block}"}</follow_up> and`)
				expect(String(nativeArgs?.question).split(block).length - 1).toBe(1)
			}
		}
	})

	it("protects two rejected spans and strips the wrappers between them (review 4848117269)", () => {
		// The cleanup loop must survive multiple rejected spans: both
		// payloads stay verbatim, the gaps and the tail are stripped as
		// before. The gap carries a legacy wrapper tag, so a cleanup that
		// copies the gap without stripping fails the test (review thread
		// 4853594681).
		const nativeArgs = nativeArgsOf({
			question:
				'Q?<follow_up>{"a":"nope1"}</follow_up> <invoke>mid</invoke> <parameter name="follow_up">{"b":"nope2"}</parameter> and <parameter name=\'follow_up\'>[]</parameter>',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([])
		expect(nativeArgs?.question).toBe(
			'Q?<follow_up>{"a":"nope1"}</follow_up> mid <parameter name="follow_up">{"b":"nope2"}</parameter> and',
		)
	})

	it("strips trailing legacy wrappers after the selected block while a span survives (review 4848117269)", () => {
		// The tail after the selected block holds no rejected span, so its
		// legacy envelope still goes while the protected span survives.
		const nativeArgs = nativeArgsOf({
			question:
				"Q?<follow_up>{\"a\":\"<parameter name='follow_up'>[]</parameter>\"}</follow_up> and <parameter name='follow_up'>[]</parameter></invoke></question>",
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([])
		expect(nativeArgs?.question).toBe(
			'Q?<follow_up>{"a":"<parameter name=\'follow_up\'>[]</parameter>"}</follow_up> and',
		)
	})

	it("recovers the real wrapper among many dead prose openings quickly (review 4848586559)", () => {
		// N dead prose openings each precede every later closing tag. The
		// payload of a prose opening cannot begin a JSON value, so its
		// closing-tag loop must be skipped instead of parsing at every
		// closing tag (quadratic attempt count, review thread 4848586559).
		const deadOpen = "Use <follow_up> tags? </follow_up> "
		const question = `Q?${deadOpen.repeat(1024)}<follow_up>[{"text":"A"}]</follow_up>`

		// Deterministic property: parse attempts must not grow with the
		// dead openings. The wall-clock guard below is only a secondary
		// net for a runaway loop.
		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?Use <follow_up> tags?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// One parse for the real payload, one for the tool arguments;
			// one call of documented headroom for harness variance.
			expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(3)
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 15000)

	it("skips the recovery when the horizon finds no completable value (review 4848586559)", () => {
		// An unterminated bracket payload completes nowhere: no parse
		// attempts, plain reject.
		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question: "Q?<follow_up>[[[[ </follow_up>" }))

		expect(result).toBeNull()
	})

	it("records a rejected span for a top-level string payload (review 4848586559)", () => {
		// A top-level JSON string parses but is not an array: the span is
		// recorded and a later standalone wrapper still recovers.
		const nativeArgs = nativeArgsOf({
			question:
				'Q?<parameter name="follow_up">"just a string" </parameter> then <follow_up>[{"text":"A"}]</follow_up>',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
		// The full returned question keeps the rejected parameter block
		// verbatim, not only the later recovered array (review thread
		// 4883298053).
		expect(nativeArgs?.question).toBe('Q?<parameter name="follow_up">"just a string" </parameter> then')
	})

	it("keeps an in-string closing tag out of the horizon (review 4848586559)", () => {
		// The in-string </follow_up> sits before the value completes: the
		// horizon skips it and the real close parses the non-array object,
		// which records the rejected span instead of recovering.
		const nativeArgs = nativeArgsOf({
			question: 'Q?<follow_up>{"a":"x</follow_up>y"} </follow_up>',
		})

		expect(nativeArgs).toBeNull()
	})

	it("records rejected spans for scalar JSON payloads (review 4848586559)", () => {
		// The walker's number and literal branches: a scalar payload parses
		// but is not an array, so the span is recorded and a later
		// standalone wrapper still recovers.
		const scalarPayloads = ["123", "-1.5e-3", "2.5e+10", "0.25", "true", "false", "null"]
		for (const payload of scalarPayloads) {
			const nativeArgs = nativeArgsOf({
				question: `Q?<parameter name="follow_up">${payload} </parameter> then <follow_up>[{"text":"A"}]</follow_up>`,
			})

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			// The full returned question keeps the rejected parameter
			// block verbatim for each scalar span (review thread
			// 4883298053).
			expect(nativeArgs?.question).toBe(`Q?<parameter name="follow_up">${payload} </parameter> then`)
		}

		// A scalar payload with no standalone wrapper stays rejected.
		for (const payload of scalarPayloads) {
			const result = NativeToolCallParser.parseToolCall(
				makeToolCall({ question: `Q?<parameter name="follow_up">${payload}</parameter>` }),
			)
			expect(result).toBeNull()
		}
	})

	it("rejects payloads whose value never completes (review 4848586559)", () => {
		// An unterminated top-level string and an unterminated in-bracket
		// string both walk past the bound: no parse attempts, plain reject.
		const unterminated = [
			'Q?<parameter name="follow_up">"never closed </parameter>',
			'Q?<follow_up>[{"a":"x</follow_up>',
			'Q?<parameter name="follow_up">1. </parameter>',
			'Q?<parameter name="follow_up">1e </parameter>',
			'Q?<parameter name="follow_up">1e+ </parameter>',
		]
		for (const question of unterminated) {
			const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))
			expect(result).toBeNull()
		}
	})

	it("bounds a malformed payload to one failed parse per opening (review 4849232201)", () => {
		// A payload whose value completes before trailing garbage cannot
		// parse at any closing tag. The whitespace-only proof skips the
		// parse attempt entirely (review thread 4850454150), and the
		// attempt still runs once when the tail is whitespace-only but
		// the value itself is invalid JSON. Either way at most one
		// attempt per opening: a retry at a later closing tag must not
		// happen.
		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			// Trailing garbage after the completed value: proven dead
			// without a parse call.
			NativeToolCallParser.parseToolCall(makeToolCall({ question: "Q?<follow_up>[]x</follow_up></follow_up>" }))
			// The tool-arguments parse does not start with "[]x"; a dead
			// payload attempt would. The whitespace-only proof skips it.
			const garbageAttempts = parseSpy.mock.calls.filter(([input]) => String(input).startsWith("[]x"))
			expect(garbageAttempts).toHaveLength(0)

			parseSpy.mockClear()

			// Whitespace-only tail with an invalid value: one attempt,
			// and no retry at the second closing tag.
			const result = NativeToolCallParser.parseToolCall(
				makeToolCall({ question: "Q?<follow_up>[1,]</follow_up></follow_up>" }),
			)

			expect(result).toBeNull()
			const valueAttempts = parseSpy.mock.calls.filter(([input]) => String(input).startsWith("[1,]"))
			expect(valueAttempts).toHaveLength(1)
			// A retry at the second closing tag adds an attempt that
			// starts with the first payload plus its closing tag.
			const retryAttempts = parseSpy.mock.calls.filter(([input]) => String(input).startsWith("[1,]</follow_up>"))
			expect(retryAttempts).toHaveLength(0)
		} finally {
			parseSpy.mockRestore()
		}
	})

	it("bounds the scan work for repeated unmatched bracket openings (review 2026-12-08)", () => {
		// N unmatched "[" openings each add bracket depth that no later "]"
		// closes before the single closing tag. The completion walk must
		// prove each opening dead in constant work instead of scanning the
		// remaining tail once per opening (a quadratic loop count). N is
		// sized so the unbounded walk needs minutes on any plausible
		// runner, keeping the work-count net red on a regression.
		const openings = "<follow_up>[".repeat(65536)
		const question = `Q?${openings}</follow_up><parameter name='follow_up'>[{"text":"A"}]</parameter>`

		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// Deterministic count: one parse for the tool arguments, one
			// for the real payload. A dead opening that reached
			// JSON.parse would add a call and fail this assertion.
			expect(parseSpy.mock.calls.length).toBe(2)
			// The work count above is the primary regression net: the
			// unbounded walk needs ~2.6e10 loop iterations (minutes) for
			// this input and would add parse calls that fail it. The
			// wall-clock line is a check performed AFTER parsing returns
			// — the test timeout cannot stop a synchronous scan — with
			// wide headroom over the linear fix.
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("bounds the scan work when raw closers remain ahead (review 4850454150)", () => {
		// N openings each hold a payload whose brackets balance only at
		// the shared closer run: the closer-count guard cannot fire, so
		// the old walk scanned the remaining tail once per opening
		// (~416 million walk iterations at N = 8000). The completion
		// must come from one precomputed match pass instead, and a
		// later valid block must still recover.
		const dead = "<follow_up>[".repeat(65536) + "]".repeat(65536) + "</follow_up>"
		const question = `Q?${dead}<follow_up>[{"text":"A"}]</follow_up>`

		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// Deterministic count: one parse for the tool arguments, one
			// for the dead first payload, one for the real payload. A
			// dead opening past the first that reached JSON.parse would
			// add a call and fail this assertion.
			expect(parseSpy.mock.calls.length).toBe(3)
			// The work count above is the primary regression net: the
			// unbounded walk needs ~2.8e10 loop iterations (minutes) for
			// this input and would add parse calls that fail it. The
			// wall-clock line is a check performed AFTER parsing returns
			// — the test timeout cannot stop a synchronous scan — with
			// wide headroom over the linear fix.
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("recovers a block whose opening sits inside an unclosed quote (review 4850454150)", () => {
		// The precomputed pass reads the stray-quote region as string
		// content, so the opening's payload start is not a code position.
		// The fallback walk must still read it as code and recover, the
		// same result the walk produced before the pass existed.
		const nativeArgs = nativeArgsOf({
			question: 'Q?he said "hello <follow_up>[{"text":"A"}]</follow_up> and left',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
	})

	it("bounds the budgeted fallback walks on a quoted dead run (review 4850454150)", () => {
		// An unmatched quote shadows N dead openings, so each fallback
		// walk re-reads the shared tail as code. The per-recovery budget
		// must bound that total scan work, and the later valid block
		// outside the quote must still recover. On the unbounded pre-fix
		// walk this input needs ~416 million loop iterations (minutes).
		const dead = '"' + "<follow_up>[".repeat(8000) + "]".repeat(8000) + "</follow_up>" + '"'
		const question = `Q?${dead}<follow_up>[{"text":"A"}]</follow_up>`

		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// Deterministic work count: one parse for the tool arguments,
			// one for the dead payload, one for the real payload. A
			// second dead attempt would add a call and fail it.
			expect(parseSpy.mock.calls.length).toBe(3)
			// The wall-clock line is a check performed AFTER parsing
			// returns; the test timeout cannot stop a synchronous scan.
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("bounds the gap proof against a long whitespace tail with many closing tags (review 4850454150)", () => {
		// The gap proof scans each opening's gap once and reads the
		// memoized offset in constant work per closing tag. A long
		// whitespace tail plus many closing tags must not rescan the
		// same tail per tag (a W*T loop count, the same class this
		// round bounds).
		const question = `Q?<follow_up>[1,]${" ".repeat(80000)}${"</follow_up>".repeat(80000)}`

		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))
			const elapsed = Date.now() - started

			expect(result).toBeNull()
			// One attempt at the first closing tag; every later tag's
			// gap carries the first tag's text, so the memoized proof
			// rejects them in constant work each.
			const attempts = parseSpy.mock.calls.filter(([input]) => String(input).startsWith("[1,]"))
			expect(attempts).toHaveLength(1)
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("recovers the real block behind a quote-shadowed dead run (review 4850454150)", () => {
		// An unmatched quote shadows N dead openings, each holding one
		// closer more than openers, so every dead opening's walk stops
		// at the whitespace proof with trailing `]` text before the
		// shared close. The proof records that malformed span without a
		// parse (review thread 4883298076), so the later dead openings
		// are content of the first span and no walk drains the budget
		// for them. The real block outside the span still recovers. On
		// the pre-fix code every dead opening walked the shared tail,
		// the budget drained, and the real block dropped: a documented
		// cost bound this span recording removes. The unterminated-
		// string test still pins the budget drain for shapes the span
		// guard cannot skip.
		const dead = '"' + "<follow_up>[".repeat(8000) + "]".repeat(8001) + "</follow_up>"
		const question = `Q?${dead}<follow_up>[{"text":"A"}]</follow_up>"`
		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// Deterministic work count: one parse for the tool arguments,
			// one for the real payload. No dead opening reaches
			// JSON.parse: the proof records its span without a parse.
			expect(parseSpy.mock.calls.length).toBe(2)
			// On the unbounded pre-fix walk this input needs minutes.
			// The wall-clock line is a check performed AFTER parsing
			// returns; the test timeout cannot stop a synchronous scan.
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("charges the fallback budget while scanning an unterminated string (review thread 4853594712)", () => {
		// Each dead opening holds one string that never closes inside the
		// walk bound: every later quote is escaped, so the scan runs past
		// the bound and returns uncharged on the pre-fix code. The scan
		// must charge the budget as it runs, so the budget drains during
		// the dead run and a later in-string block cannot walk. The late
		// block holds no quote, so no unescaped quote ends the pass's
		// string region before it.
		const dead = '<follow_up>[a\\"' + "x".repeat(400) + "</follow_up>"
		const question = `Q?${dead.repeat(300)}<follow_up>[1]</follow_up>`

		const result = NativeToolCallParser.parseToolCall(makeToolCall({ question }))

		expect(result).toBeNull()
	}, 30000)

	it("checks one span per opening when many rejected spans exist (review thread 4853594688)", () => {
		// N rejected string payloads each add a span, and one final
		// wrapper recovers. The guard must read only the latest span:
		// reading every span per opening is a quadratic loop count
		// (~5e9 comparisons at N = 100000). The linear guard runs in
		// well under a second.
		const blocks = 100000
		const dead = '<parameter name="follow_up">"s"</parameter>'
		const question = `Q?${dead.repeat(blocks)}<follow_up>[{"text":"A"}]</follow_up>`

		const parseSpy = vi.spyOn(JSON, "parse")
		try {
			const started = Date.now()
			const nativeArgs = nativeArgsOf({ question })
			const elapsed = Date.now() - started

			expect(nativeArgs).not.toBeNull()
			expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
			expect(nativeArgs?.question).toContain("Q?")
			expect(nativeArgs?.question).not.toContain('"text"')
			// Deterministic work count: one parse per dead payload plus
			// the real payload and the tool arguments. A double pass
			// over the spans adds no calls, so the wall-clock line
			// stays the net for the guard itself: a check performed
			// AFTER parsing returns, not a limit on the scan.
			expect(parseSpy.mock.calls.length).toBe(blocks + 2)
			expect(elapsed).toBeLessThan(10000)
		} finally {
			parseSpy.mockRestore()
		}
	}, 30000)

	it("rejects a nested wrapper inside a payload with trailing invalid text (review 4883298076)", () => {
		// The completion scan stops after `[]`; the trailing `x` sits
		// before the known `</parameter>` boundary. The bounded payload
		// is malformed, so the nested <follow_up> inside it is content,
		// not a wrapper.
		const result = NativeToolCallParser.parseToolCall(
			makeToolCall({
				question: 'Q?<parameter name="follow_up">[]x<follow_up>[{"text":"A"}]</follow_up></parameter>',
			}),
		)

		expect(result).toBeNull()
	})

	it("keeps a standalone wrapper after a trailing-invalid-text payload eligible (review 4883298076)", () => {
		// The dead payload records its span without a parse; the wrapper
		// after the span still recovers, and the dead block survives
		// verbatim in the shown question.
		const nativeArgs = nativeArgsOf({
			question: 'Q?<parameter name="follow_up">[]x</parameter> then <follow_up>[{"text":"A"}]</follow_up>',
		})

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
		expect(nativeArgs?.question).toBe('Q?<parameter name="follow_up">[]x</parameter> then')
	})

	it("bounds the tag cleanup work on repeated incomplete tag starts (review 4883298083)", () => {
		// After recovery, the cleanup replacements run over the
		// remaining text. A repeated incomplete tag start must not
		// rescan the same suffix at every start: each failed tag scan
		// stops at the next `<`. Complete tags with attributes stay
		// removable. On the unbounded pre-fix scan this input needs
		// ~17 s, so the wall-clock line — a check performed AFTER
		// parsing returns, not a limit on the scan — goes red on a
		// regression.
		const dead = "<invoke ".repeat(40000)
		const question =
			`Q?${dead}<follow_up>[{"text":"A"}]</follow_up>` +
			'<parameter name="other">v</parameter><invoke name="x">c</invoke>'

		const started = Date.now()
		const nativeArgs = nativeArgsOf({ question })
		const elapsed = Date.now() - started

		expect(nativeArgs).not.toBeNull()
		expect(nativeArgs?.follow_up).toEqual([{ text: "A" }])
		// The incomplete starts are not tags and survive verbatim; the
		// complete tags with attributes are removed.
		expect(nativeArgs?.question).toContain("<invoke <invoke ")
		expect(nativeArgs?.question).toContain("vc")
		expect(nativeArgs?.question).not.toContain('<parameter name="other">')
		expect(nativeArgs?.question).not.toContain('<invoke name="x">')
		expect(elapsed).toBeLessThan(10000)
	}, 90000)
})
