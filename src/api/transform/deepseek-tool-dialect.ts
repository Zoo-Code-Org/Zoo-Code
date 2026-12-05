/**
 * DeepSeek tool dialect compiler (issue #547, defects 1 and 2).
 *
 * DeepSeek's function-calling gateway cannot compile strict-mode tool
 * schemas: the DeepSeek API rejects constraint keywords such as "minLength"
 * at schema compilation time (HTTP 422), and the gateways in front of the
 * API - the issue names OpenRouter and Cerebras proxies - additionally
 * reject "pattern" (the native DeepSeek guide lists pattern as supported
 * and minLength as unsupported; Draft 2020-12 itself defines both
 * keywords), and strict mode's forced all-properties-required rule makes
 * the model emit values for parameters the tool treats as optional
 * (endless "missing required parameter" retries on read_file's
 * limit/offset).
 *
 * This compiler relaxes the schema instead of tightening it:
 * - the caller sends the tool with strict disabled, so declared optionality
 *   survives (the declared `required` array is preserved untouched at every
 *   nesting level);
 * - keywords DeepSeek gateways reject are removed and re-encoded as readable
 *   description hints, so the model still sees the constraint they carried;
 * - schema maps are compiled depth-first: properties, $defs, definitions and
 *   dependentSchemas (a constraint inside a dependent schema reaches the
 *   gateway exactly like one on a property);
 * - compilation never turns a satisfiable schema into an unsatisfiable one:
 *   removing patternProperties relaxes a retained additionalProperties rule
 *   and a retained unevaluatedProperties rule (a false rule becomes true; a
 *   schema-valued rule re-admits the removed pattern rules as alternatives,
 *   so the keys they evaluated stay accepted), a moved rule carries no
 *   reference that only resolves through a removed location: such a pointer
 *   is inlined with its compiled target, and a rule that references itself
 *   through the removed location relaxes the retained rule instead (issue
 *   #547 review 6089521528), a relocation that would grow past the
 *   expansion budget relaxes the retained rule instead (issue #547 review
 *   4723722021), literal values under const, enum, default and examples are
 *   never rewritten in either walk (issue #547 reviews 4723722038,
 *   4732328344), and a reference that
 *   survives outside the moved rules - a retained property's pointer
 *   through the removed location - is inlined the same way, because
 *   compilation deletes the location the pointer names (issue #547 review
 *   4725679720), the repair keeps a surviving reference's sibling keywords
 *   beside the inlined target (issue #547 review 4732328339), a moved
 *   reference's
 *   sibling keywords stay on the outer schema beside the inlined target so
 *   Draft 2020-12 annotation visibility survives (issue #547 review
 *   4723722028), a surviving reference's literal-valued siblings stay
 *   verbatim while its schema-map siblings relocate (issue #547 review
 *   4725307765), removing contains relaxes a
 *   retained unevaluatedItems restriction the same way, and a retained
 *   prefixItems is no complete evaluator: only a retained items keeps the
 *   array restriction, whether or not a prefixItems sits beside it (issue
 *   #547 review 4719935091, review 4725679660), a oneOf whose branches - or
 *   whose branches'
 *   reference targets - changed moves under anyOf as its own allOf conjunct
 *   (an unchanged sibling anyOf keeps applying on its own), a not whose
 *   predicate changed is dropped, and a conditional whose if predicate
 *   changed loses its then/else branches: the predicate itself stays,
 *   because a bare if asserts nothing and its property evaluations must
 *   keep reaching a retained unevaluatedProperties rule (issue #547 review
 *   4725679712), a schema-valued unevaluatedProperties or unevaluatedItems
 *   rule compiles like any other subschema (issue #547 review 4725679716),
 *   and an evaluation lost inside a child applicator relaxes a retained
 *   unevaluatedProperties rule like a removal at the same level (issue #547
 *   review 4725679723). The loss check runs per branch, so a changed
 *   sibling no longer suppresses an unchanged branch's reference check
 *   (issue #547 review 4732328304); a kept conditional branch that lost
 *   contains records the same item loss (issue #547 review 4732328331),
 *   and an unchanged dependentSchemas entry checks its reference targets
 *   (issue #547 review 4732328322). A predicate that only references schemas
 *   ($ref) counts as changed when a referenced target itself compiles
 *   differently (each original rule stays in the hint): the pointer
 *   collection visits schema positions only, because a "$ref" inside const
 *   is the asserted value (issue #547 review 4725679699), and a target
 *   whose compilation probe runs past the depth limit counts as changed,
 *   never unchanged (issue #547 review 4725679706; the probe counts each
 *   schema-map entry as one level, like compilation, issue #547 review
 *   4732328316). Local pointers resolve
 *   with URI-fragment decoding and canonical array indices (issue #547
 *   review 4725679702, review 4725679704), and a moved reference charges
 *   the relocation budget before it descends, so a long acyclic chain
 *   stops at the budget instead of the call stack (issue #547 review
 *   4725679710);
 * - compilation is pure: the caller-owned schema object is never mutated;
 * - finished node compilations are memoized per document, because predicate
 *   checks recompile shared reference targets and an unmemoized chain of
 *   $ref-linked definitions costs exponential work on a small schema
 *   (issue #547 review 4719419419);
 *
 * Unlike stripUnsupportedStrictKeywords (the strict-mode sanitizer applied for
 * strict: true endpoints), this runs regardless of strictness and never
 * touches `required`. MCP tool schemas are the main source of pattern /
 * minLength keywords, which is why the DeepSeek handler applies this to every
 * function tool, MCP or not.
 *
 * See https://api-docs.deepseek.com for the function calling guide and the
 * strict-mode subset this compiler works around.
 */

const DEEPSEEK_REJECTED_SCHEMA_KEYWORDS = new Set([
	"pattern",
	"patternProperties",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"minItems",
	"maxItems",
	"uniqueItems",
	"contains",
	"minContains",
	"maxContains",
	"minProperties",
	"maxProperties",
])

// Guards against pathological (deeply nested or cyclic-by-construction)
// schemas: past this depth the remaining nodes are passed through uncompiled.
const MAX_SCHEMA_DEPTH = 32

// A relocation may inline an acyclic reference graph whose output grows
// exponentially (each level referenced twice doubles the copy count), and
// cycle detection cannot see that. Relocation counts the nodes it creates
// and abandons past this budget; the caller relaxes the retained rule
// instead of moving it (issue #547 review 4723722021).
const MAX_RELOCATION_NODES = 4096

// The relocation descent follows REFERENCE targets, not the schema tree, so
// an acyclic reference chain has no structural depth bound: the budget alone
// counts nodes, and 4096 stacked calls still outrun the JS stack before the
// budget fires. The active descent depth is capped at a level far inside the
// stack and far above any legitimate reference chain; hitting it abandons
// the relocation exactly like the budget (issue #547 review 4725679710).
const MAX_RELOCATION_ACTIVE_DEPTH = 512

// Literal-valued keywords carry instance data, not schemas: a "$ref"-shaped
// object inside them is a value a caller asserts against, never a reference
// to inline (issue #547 review 4723722038).
const LITERAL_VALUE_KEYWORDS = new Set(["const", "enum", "default", "examples"])

// A record under one of these keywords is a name-to-schema map: its keys are
// property or definition names, never schema keywords, so a name that happens
// to match a literal keyword must not suppress relocation of the schema
// beneath it (issue #547 review 4724111355). The set matches the compiler's
// own map traversal; patternProperties is rejected before relocation runs.
const SCHEMA_MAP_KEYWORDS = new Set(["properties", "$defs", "definitions", "dependentSchemas"])

/**
 * A schema-map keyword's record value holds schemas under name keys, so the
 * relocation walk descends into it in map mode.
 */
function entersSchemaMap(key: string, value: unknown): boolean {
	return SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)
}

/**
 * Per-document memo of finished node compilations. The same schema object at
 * the same depth always compiles to the same output, and the predicate checks
 * (if, oneOf branches, not) recompile shared reference targets: without the
 * memo a chain of $ref-linked definitions recompiles every level once per
 * referencing predicate, which is exponential work on a small acyclic schema
 * and blocks the synchronous request path (issue #547 review 4719419419).
 */
type SchemaCompileMemo = WeakMap<object, Map<number, unknown>> & { evalWalks: EvaluationWalkCaches }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The record keys whose values compilation descends into (one depth level
 * down), beside every array of subschemas. A reference-target probe can
 * only ever see this part of the target inside the depth limit.
 */
const COMPILED_CONTAINER_KEYS = new Set([
	...SCHEMA_MAP_KEYWORDS,
	"items",
	"anyOf",
	"oneOf",
	"allOf",
	"prefixItems",
	"not",
	"if",
	"then",
	"else",
	"additionalProperties",
	"propertyNames",
	"unevaluatedProperties",
	"unevaluatedItems",
])

/**
 * Structural depth of a schema subtree in the levels compilation descends,
 * bounded by DISTINCT nodes: the reference-target probe must know whether
 * it can see the whole target inside the depth limit (issue #547 round-7
 * review). A schema-map entry costs one level, exactly like compilation's
 * own traversal (issue #547 review 4732328316). An explicit level sweep
 * keeps the walk off the call stack, like the evaluation-loss walks.
 */
function compiledSubtreeDepth(value: unknown): number {
	if (!isRecord(value) && !Array.isArray(value)) {
		return 0
	}
	let deepest = 0
	const seen = new Set<unknown>([value])
	let level: unknown[] = [value]
	while (level.length > 0) {
		deepest += 1
		const next: unknown[] = []
		for (const node of level) {
			const entries: unknown[] = []
			if (Array.isArray(node)) {
				// A wide array (a reference target with 200000 allOf
				// entries) is appended per entry: the spread form checks
				// stack space for every argument and the conversion dies
				// with a RangeError before the relocation budget can
				// apply (issue #547 round-11 review).
				for (const entry of node) {
					entries.push(entry)
				}
			} else if (isRecord(node)) {
				for (const key of COMPILED_CONTAINER_KEYS) {
					if (!(key in node)) {
						continue
					}
					const child = node[key]
					if (isRecord(child) && entersSchemaMap(key, child)) {
						// Compilation descends into each schema-map ENTRY one
						// level down, not into the map record: the depth check
						// must measure the same levels or the probe
						// misjudges which part of the target it can see
						// inside the limit (issue #547 review 4732328316).
						for (const entry of Object.values(child)) {
							entries.push(entry)
						}
					} else {
						entries.push(child)
					}
				}
			}
			for (const entry of entries) {
				if ((isRecord(entry) || Array.isArray(entry)) && !seen.has(entry)) {
					seen.add(entry)
					next.push(entry)
				}
			}
		}
		level = next
	}
	return deepest
}

/**
 * A schema whose only key is "$ref": a pure reference forwarder compiles to
 * itself at every depth, so its reference-target probe is always equal.
 */
function isPureRefForwarder(node: unknown): node is { $ref: string } {
	return isRecord(node) && Object.keys(node).length === 1 && typeof node.$ref === "string"
}

/**
 * Structural equality for compiled-vs-original schema nodes: compilation
 * rebuilds nodes in input key order and appends a description only when it
 * removed keywords, so an unchanged node serializes identically.
 */
function deepEqualJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Collects every local "$ref" JSON pointer mentioned anywhere inside a
 * predicate subtree. A reference applies its target schema at validation
 * time, so a predicate whose own object is unchanged can still behave
 * differently when one of its targets compiles differently. Only schema
 * positions are visited: a "$ref" inside a literal-valued keyword (const,
 * enum, default, examples) is the asserted value, not a reference, and
 * collecting it would report a stable predicate as changed (issue #547
 * review 4725679699). Inside a name-to-schema map the keys are names, and
 * an entry named after a literal keyword still carries a schema.
 */
function collectRefPointers(value: unknown, seen: Set<unknown>, out: string[], insideSchemaMap = false): void {
	if (Array.isArray(value)) {
		for (const entry of value) {
			collectRefPointers(entry, seen, out, insideSchemaMap)
		}
		return
	}
	if (!isRecord(value) || seen.has(value)) {
		return
	}
	seen.add(value)
	if (typeof value.$ref === "string") {
		out.push(value.$ref)
	}
	for (const [key, entry] of Object.entries(value)) {
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			continue
		}
		collectRefPointers(entry, seen, out, insideSchemaMap ? false : entersSchemaMap(key, entry))
	}
}

/**
 * Splits a "#/..." pointer into its decoded segments. The fragment is a URI
 * fragment, so RFC 6901 section 6 percent-decodes the WHOLE fragment before
 * the pointer is evaluated: the leading-slash check and the segment split
 * see the decoded form, a target named "a b" matches the pointer segment
 * "a%20b" (issue #547 review 4725679702), and the spelling
 * "#%2FpatternProperties%2Fy" names "/patternProperties/y" (issue #547
 * round-7 review). The JSON Pointer "~" escapes decode after the split.
 * Both resolution and lost-key classification share this parser. A
 * malformed percent-escape keeps the raw fragment, which preserves the
 * previous behavior for pointers that were never valid.
 */
function decodePointerSegments(ref: string): string[] | undefined {
	if (!ref.startsWith("#")) {
		return undefined
	}
	let fragment = ref.slice(1)
	try {
		fragment = decodeURIComponent(fragment)
	} catch {
		fragment = ref.slice(1)
	}
	if (!fragment.startsWith("/")) {
		return undefined
	}
	const segments: string[] = []
	for (const rawSegment of fragment.slice(1).split("/")) {
		segments.push(rawSegment.replace(/~1/g, "/").replace(/~0/g, "~"))
	}
	return segments
}

/**
 * Resolves a "#/..." JSON pointer against the original root schema. Anything
 * else (external URIs, the whole-document "#" form, dangling pointers) is
 * reported unresolved. A segment that names an array index resolves into
 * the array when it is canonical (no leading zero): a moved rule can
 * reference "#/patternProperties/x/allOf/0", and the pointer is valid
 * before compilation (issue #547 review 4725679704).
 */
function resolveLocalRef(root: unknown, ref: string): { resolved: boolean; target: unknown } {
	const segments = decodePointerSegments(ref)
	if (!segments) {
		return { resolved: false, target: undefined }
	}
	let node: unknown = root
	for (const segment of segments) {
		if (Array.isArray(node)) {
			if (!/^(0|[1-9][0-9]*)$/.test(segment) || Number(segment) >= node.length) {
				return { resolved: false, target: undefined }
			}
			node = node[Number(segment)]
			continue
		}
		if (!isRecord(node) || !Object.prototype.hasOwnProperty.call(node, segment)) {
			return { resolved: false, target: undefined }
		}
		node = node[segment]
	}
	return { resolved: true, target: node }
}

/**
 * A predicate is reference-stable when every schema its "$ref"s resolve in
 * the original root and compiles unchanged: the compiled document keeps the
 * pointer path, so the retained predicate then behaves exactly as declared.
 * An unresolvable or relaxed target means a retained predicate would apply
 * constraints the original did not have - a tightening (issue #547 review
 * 4716476940).
 */
function referencesUnchangedTargets(refs: string[], root: unknown, depth: number, memo: SchemaCompileMemo): boolean {
	for (const ref of refs) {
		const resolved = resolveLocalRef(root, ref)
		if (!resolved.resolved) {
			return false
		}
		if (isPureRefForwarder(resolved.target)) {
			// A schema whose only key is "$ref" compiles to itself at
			// every depth: no key of it is ever stripped, so the probe is
			// always equal and there are no inner levels a deep probe
			// could skip. Its own target was checked when the forwarder
			// compiled at its emitted location, so the link costs one
			// step instead of one probe compile per depth level (issue
			// #547 round-7 review; the 120000-alias regressions stay
			// linear).
			continue
		}
		if (depth + compiledSubtreeDepth(resolved.target) > MAX_SCHEMA_DEPTH) {
			// The probe enters the target at depth + 1, so a target whose
			// compiled levels run past the depth limit makes the probe
			// skip its inner levels: those levels still emit from the
			// root $defs at depth 1, where their rejected keywords ARE
			// stripped. An unchanged-looking probe that skipped part of
			// the target is inconclusive, never unchanged, and the caller
			// relaxes instead of keeping the predicate (issue #547 review
			// 4725679706, round-7 review: the probe may stop inside the
			// target, not only before it).
			return false
		}
		if (!deepEqualJson(compileSchemaNode(resolved.target, depth + 1, root, memo), resolved.target)) {
			return false
		}
	}
	return true
}

/**
 * Keys a moved rule's pointer must not traverse: compilation removes these
 * keywords outright (the rejected set) or rewrites them into another
 * structure (the retained rules the relaxations replace), so a pointer
 * through them targets a location the compiled document does not have and
 * the reference could not resolve at validation time (issue #547 review
 * 6089521528).
 */
const POINTER_KEYS_LOST_IN_COMPILATION = new Set([
	...DEEPSEEK_REJECTED_SCHEMA_KEYWORDS,
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"additionalProperties",
	"unevaluatedProperties",
	"unevaluatedItems",
])

function pointerTraversesLostKey(ref: string): boolean {
	const segments = decodePointerSegments(ref)
	if (!segments) {
		// External URIs and the whole-document "#" form never depended on a
		// local document location.
		return false
	}
	return segments.some((segment) => POINTER_KEYS_LOST_IN_COMPILATION.has(segment))
}

/**
 * Rewrites the local references inside a rule that compilation moves to
 * another document location. A pointer whose path traverses a lost key is
 * replaced with its resolved, compiled target - the same schema a retained
 * pointer would have resolved to - so the moved rule keeps the constraints
 * it declared instead of an unresolvable reference. Siblings of a rewritten
 * "$ref" stay on the outer schema beside the inlined target under one allOf
 * conjunct: Draft 2020-12 collects evaluation annotations from adjacent
 * keywords and from the schemas one object applies in place, and a sibling
 * allOf branch is not such an application, so an evaluation keyword moved
 * inside the conjunct would lose sight of the inlined target's annotations
 * and reject values the original accepted (issue #547 review 4723722028).
 * Literal values under const, enum, default and examples are instance data,
 * never schemas, and pass through untouched inside a schema object (issue
 * #547 review 4723722038) - inside a name-to-schema map (properties, $defs,
 * definitions, dependentSchemas) the keys are names, and an entry named
 * const still carries a schema that relocates (issue #547 review
 * 4724111355). Existing allOf conjuncts of the rewritten reference stay
 * conjuncts and relocate through the same walk, so a conjunct's own
 * reference through the removed location stays resolvable (issue #547
 * review 4724111350).
 * The rule's reference is kept when its pointer is external, never resolved
 * locally even in the original, or still resolves in the compiled document;
 * a surviving reference's sibling keywords still relocate through the same
 * walk while its literal-valued siblings stay verbatim, and an unresolvable
 * pointer keeps the rule exactly as the untouched pass-through would
 * (issue #547 review 4724550474, review 4725307765). An acyclic
 * reference graph can still branch, so relocation
 * counts the nodes it creates and abandons past MAX_RELOCATION_NODES - the
 * caller then relaxes instead of moving the rule (issue #547 review
 * 4723722021). abandon.hit marks both the cycle stop and the budget stop.
 * Pure: the input node is never mutated.
 */
function relocateMovedRefs(
	node: unknown,
	root: unknown,
	depth: number,
	memo: SchemaCompileMemo,
	chain: Set<unknown>,
	abandon: { hit: boolean },
	budget: { remaining: number },
	activeDepth: { count: number },
	insideSchemaMap: boolean,
): unknown {
	if (abandon.hit) {
		return node
	}
	if (Array.isArray(node)) {
		budget.remaining -= 1
		if (budget.remaining <= 0) {
			abandon.hit = true
			return node
		}
		const out: unknown[] = []
		for (const entry of node) {
			out.push(relocateMovedRefs(entry, root, depth, memo, chain, abandon, budget, activeDepth, insideSchemaMap))
		}
		return out
	}
	if (!isRecord(node)) {
		return node
	}
	if (typeof node.$ref === "string") {
		const ref: string = node.$ref
		if (!pointerTraversesLostKey(ref)) {
			// The reference itself survives compilation, but its sibling
			// keywords can still carry references through the removed
			// location: keep the reference and relocate the siblings
			// through the same walk (issue #547 review 4724550474).
			budget.remaining -= 1
			if (budget.remaining <= 0) {
				abandon.hit = true
				return node
			}
			const out: Record<string, unknown> = {}
			for (const [key, value] of Object.entries(node)) {
				// A literal-valued sibling carries instance data, not a
				// schema: a "$ref"-shaped value under const stays verbatim
				// (issue #547 review 4723722038, review 4725307765).
				if (LITERAL_VALUE_KEYWORDS.has(key)) {
					defineOwnKey(out, key, value)
					continue
				}
				defineOwnKey(
					out,
					key,
					relocateMovedRefs(
						value,
						root,
						depth,
						memo,
						chain,
						abandon,
						budget,
						activeDepth,
						entersSchemaMap(key, value),
					),
				)
			}
			if (abandon.hit) {
				return node
			}
			return out
		}
		const resolved = resolveLocalRef(root, ref)
		if (!resolved.resolved) {
			// The pointer never resolved in the original document either:
			// keep it exactly as the untouched pass-through would.
			return node
		}
		if (chain.has(resolved.target)) {
			abandon.hit = true
			return node
		}
		chain.add(resolved.target)
		// The budget is charged BEFORE the descent, and the active descent
		// depth is bounded beside it: every link of a long acyclic chain
		// consumes one unit and one active frame before the next recursion
		// fires, so a chain stops at the bounds instead of outrunning the
		// call stack (issue #547 review 4725679710). The existing fallback
		// for oversized moves is the same abandon the budget already
		// triggers.
		budget.remaining -= 1
		activeDepth.count += 1
		if (budget.remaining <= 0 || activeDepth.count > MAX_RELOCATION_ACTIVE_DEPTH) {
			chain.delete(resolved.target)
			activeDepth.count -= 1
			abandon.hit = true
			return node
		}
		// A canonical array index can point at an array member (review
		// 4725679704): compileSchemaNode passes arrays through unchanged,
		// so the members compile here.
		const compiledTarget = Array.isArray(resolved.target)
			? resolved.target.map((entry) => compileSchemaNode(entry, depth + 1, root, memo))
			: compileSchemaNode(resolved.target, depth + 1, root, memo)
		const inlined = relocateMovedRefs(compiledTarget, root, depth, memo, chain, abandon, budget, activeDepth, false)
		activeDepth.count -= 1
		chain.delete(resolved.target)
		if (abandon.hit) {
			return node
		}
		// Existing conjuncts keep their indices and the inlined target
		// appends after them: a retained pointer to "#/.../allOf/<index>"
		// resolves against the COMPILED document, and prepending the
		// inlined target would re-point that index at a different schema
		// and tighten it (issue #547 round-7 review).
		const conjuncts: unknown[] = []
		const rest: Record<string, unknown> = {}
		for (const [key, value] of Object.entries(node)) {
			if (key === "$ref") {
				continue
			}
			if (key === "allOf" && Array.isArray(value)) {
				// Existing conjuncts stay conjuncts; only the inlined target
				// joins them, every other keyword keeps its outer position.
				// Each conjunct relocates through the same walk first: a
				// conjunct can carry its own reference through the removed
				// location, and the pointer would dangle in the compiled
				// document (issue #547 review 4724111350).
				for (const conjunct of value) {
					conjuncts.push(
						relocateMovedRefs(conjunct, root, depth, memo, chain, abandon, budget, activeDepth, false),
					)
				}
				continue
			}
			if (LITERAL_VALUE_KEYWORDS.has(key)) {
				defineOwnKey(rest, key, value)
				continue
			}
			defineOwnKey(
				rest,
				key,
				relocateMovedRefs(
					value,
					root,
					depth,
					memo,
					chain,
					abandon,
					budget,
					activeDepth,
					entersSchemaMap(key, value),
				),
			)
		}
		// The inlined target joins LAST, after every existing conjunct.
		conjuncts.push(inlined)
		if (abandon.hit) {
			return node
		}
		if (Object.keys(rest).length === 0 && conjuncts.length === 1) {
			return inlined
		}
		const out: Record<string, unknown> = {}
		defineOwnKey(out, "allOf", conjuncts)
		for (const [key, value] of Object.entries(rest)) {
			defineOwnKey(out, key, value)
		}
		return out
	}
	budget.remaining -= 1
	if (budget.remaining <= 0) {
		abandon.hit = true
		return node
	}
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(node)) {
		// A map's keys are names, so the literal exclusion applies only
		// inside schema objects: an entry named const keeps relocating the
		// schema beneath it (issue #547 review 4724111355).
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			defineOwnKey(out, key, value)
			continue
		}
		defineOwnKey(
			out,
			key,
			relocateMovedRefs(
				value,
				root,
				depth,
				memo,
				chain,
				abandon,
				budget,
				activeDepth,
				insideSchemaMap ? false : entersSchemaMap(key, value),
			),
		)
	}
	return out
}

/**
 * Per-document cache for the evaluation-loss walks. A walk's answer for a
 * node depends only on the nodes the walk reaches, and one walk visits every
 * node its answer depends on, so every visited node caches the same answer.
 * The direct-$ref check runs the walks for every compiling reference node,
 * and without the cache a long reference chain would repeat the whole tail
 * walk per link - quadratic work on the synchronous request path (issue #547
 * round-7 review). Created per compilation, so compilation stays pure.
 */
type EvaluationLossCache = WeakMap<object, boolean>

/**
 * One cache PER walk kind: a walk's FALSE answer means "this node reaches
 * none of MY keyword", which a different walk must not read.
 */
type EvaluationWalkCaches = {
	patternProperties: EvaluationLossCache
	contains: EvaluationLossCache
	itemEvaluator: EvaluationLossCache
}

/**
 * Whether any node matching hasKeyword sits anywhere inside a subtree,
 * following local reference targets with cycle protection: a rule behind a
 * "$ref" applies its evaluations at validation time exactly like an inline
 * one. An explicit worklist instead of recursion: seen bounds the walk by
 * DISTINCT nodes, so a long acyclic chain of reference aliases costs linear
 * work and never one call frame per alias (issue #547 reviews 4728045838,
 * 4726390999). Every node the walk visits caches the walk's answer.
 */
function containsSchemaKeyword(
	value: unknown,
	seen: Set<unknown>,
	root: unknown,
	cache: EvaluationLossCache,
	hasKeyword: (node: Record<string, unknown>) => boolean,
): boolean {
	if (isRecord(value)) {
		const cached = cache.get(value)
		if (cached !== undefined) {
			return cached
		}
	}
	let found = false
	const pending: unknown[] = [value]
	// How each enqueued node was reached: on a hit, only the path from the
	// start value to the keyword node may cache TRUE - sibling branches the
	// walk visited first cannot reach the keyword. The losing searches
	// (FALSE) still cache every visited node, and those are the quadratic
	// case on a long reference chain.
	const parents = new Map<unknown, unknown>()
	while (pending.length > 0) {
		const node = pending.pop()
		if (Array.isArray(node)) {
			for (const entry of node) {
				if (!parents.has(entry)) {
					parents.set(entry, node)
				}
				pending.push(entry)
			}
			continue
		}
		if (!isRecord(node) || seen.has(node)) {
			continue
		}
		seen.add(node)
		if (typeof node.$ref === "string") {
			const resolved = resolveLocalRef(root, node.$ref)
			if (resolved.resolved) {
				if (!parents.has(resolved.target)) {
					parents.set(resolved.target, node)
				}
				pending.push(resolved.target)
			}
		}
		if (hasKeyword(node)) {
			found = true
			let pathNode: unknown = node
			while (isRecord(pathNode) && cache.get(pathNode) !== true) {
				cache.set(pathNode, true)
				pathNode = parents.get(pathNode)
			}
			break
		}
		for (const entry of Object.values(node)) {
			if (!parents.has(entry)) {
				parents.set(entry, node)
			}
			pending.push(entry)
		}
	}
	// A FALSE answer is the only one every visited node shares: the walk
	// saw the whole reachable set of each of them and found no keyword. A
	// TRUE answer is cached only along the path that reached the keyword.
	if (!found) {
		for (const node of seen) {
			if (isRecord(node)) {
				cache.set(node, false)
			}
		}
	}
	return found
}

/**
 * Whether a patternProperties rule sits anywhere inside a subtree: a child
 * applicator (allOf) that carried one loses the property evaluations the
 * rule performed when compilation removes it, and a retained
 * unevaluatedProperties rule at the ENCLOSING level then forbids the keys
 * the child evaluated (issue #547 review 4725679723).
 */
function containsPatternProperties(
	value: unknown,
	seen: Set<unknown>,
	root: unknown,
	caches: EvaluationWalkCaches,
): boolean {
	return containsSchemaKeyword(value, seen, root, caches.patternProperties, (node) => "patternProperties" in node)
}

/**
 * Whether a contains rule sits anywhere inside a subtree: a child applicator
 * branch that carried one loses the item evaluations the rule performed when
 * compilation removes it, and a retained unevaluatedItems rule at the
 * ENCLOSING level then forbids the items the branch evaluated (issue #547
 * review 4726104165, reference form 4726390999).
 */
function containsContainsRule(
	value: unknown,
	seen: Set<unknown>,
	root: unknown,
	caches: EvaluationWalkCaches,
): boolean {
	return containsSchemaKeyword(value, seen, root, caches.contains, (node) => "contains" in node)
}

/**
 * Whether an item evaluator (items, prefixItems or contains) sits anywhere
 * inside a subtree, following local reference targets with cycle
 * protection: a wholly dropped branch removes every evaluation its
 * evaluators performed, and a retained unevaluatedItems rule then forbids
 * the items they annotated (issue #547 round-7 review).
 */
function containsItemEvaluator(
	value: unknown,
	seen: Set<unknown>,
	root: unknown,
	caches: EvaluationWalkCaches,
): boolean {
	return containsSchemaKeyword(
		value,
		seen,
		root,
		caches.itemEvaluator,
		(node) => "items" in node || "prefixItems" in node || "contains" in node,
	)
}

/**
 * Explicit own-property creation: a schema key like "__proto__" (legal in
 * JSON and produced by JSON.parse as an own property) must become an own data
 * property of the compiled copy, never a prototype change (issue #547 review
 * 4712438384).
 */
function defineOwnKey(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/**
 * Renders removed constraints as readable description text so the model keeps
 * seeing the constraint the schema carried (the endpoint ignores them, the
 * caller side still benefits).
 */
function describeRemovedConstraints(removed: Record<string, unknown>): string {
	const parts = Object.entries(removed).map(([key, value]) => {
		if (key === "pattern" && typeof value === "string") {
			return `value must match /${value}/`
		}
		return `${key}: ${JSON.stringify(value)}`
	})
	return `DeepSeek compatibility (constraint kept for the caller): ${parts.join("; ")}`
}

/**
 * Recursively compiles one schema node. Returns a new object; the input is
 * never mutated. Container positions (properties, items, combinators and the
 * keyword-driven schema values) are compiled depth-first.
 */
function compileSchemaNode(schema: unknown, depth: number, root: unknown, memo: SchemaCompileMemo): unknown {
	if (!isRecord(schema) || depth > MAX_SCHEMA_DEPTH) {
		return schema
	}

	// Compilation is a pure function of (schema, depth, root): a finished
	// (node, depth) pair can be reused by every later predicate that walks
	// the same target at the same depth (issue #547 review 4719419419).
	const memoized = memo.get(schema)?.get(depth)
	if (memoized !== undefined) {
		return memoized
	}

	const result: Record<string, unknown> = {}
	const removed: Record<string, unknown> = {}
	let relaxedOneOf: unknown[] | undefined
	// A child applicator branch lost patternProperties and with it the
	// property evaluations the enclosing unevaluatedProperties rule relies
	// on (issue #547 review 4725679723).
	let childEvaluationLost = false
	// A changed child applicator branch that carried contains loses the item
	// evaluations that rule performed; the stranded unevaluatedItems rule
	// relaxes below (review 4726104165).
	let childItemEvaluationLost = false

	// A conditional whose `if` predicate compilation changes cannot keep its
	// branches: the compiled predicate selects then/else for values the
	// original rejected, and a retained then would reject them all. Detect
	// the change before the key loop so the decision cannot depend on key
	// order (issue #547 review 4713747391). The predicate compiles exactly
	// once per level and the key loop reuses this copy, so a chain of
	// unchanged conditionals costs linear work, not exponential
	// (issue #547 review 4714821172); the memo below also deduplicates the
	// reference-target compilations (issue #547 review 4719419419).
	const compiledIf = isRecord(schema.if) ? compileSchemaNode(schema.if, depth + 1, root, memo) : undefined
	let conditionalRelaxed = compiledIf !== undefined && !deepEqualJson(compiledIf, schema.if)
	if (!conditionalRelaxed && compiledIf !== undefined) {
		// The predicate object compiled unchanged, but predicates that only
		// reference schemas ($ref) apply their targets at validation time: a
		// relaxed target turns the retained predicate into a different rule
		// (issue #547 review 4716476940).
		const refs: string[] = []
		collectRefPointers(schema.if, new Set(), refs)
		if (refs.length > 0 && !referencesUnchangedTargets(refs, root, depth, memo)) {
			conditionalRelaxed = true
		}
	}

	for (const [key, value] of Object.entries(schema)) {
		if (DEEPSEEK_REJECTED_SCHEMA_KEYWORDS.has(key)) {
			defineOwnKey(removed, key, value)
			continue
		}

		if (key === "properties" || key === "$defs" || key === "definitions" || key === "dependentSchemas") {
			if (isRecord(value)) {
				const compiled: Record<string, unknown> = {}
				for (const [name, subSchema] of Object.entries(value)) {
					const compiledEntry = compileSchemaNode(subSchema, depth + 1, root, memo)
					if (key === "dependentSchemas") {
						if (!deepEqualJson(compiledEntry, subSchema)) {
							// A dependent schema applies to the SAME object
							// instance as this level's unevaluatedProperties
							// rule: a changed entry that carried
							// patternProperties loses the key evaluations the
							// rule relied on, and the restriction relaxes below
							// (issue #547 round-7 review). An ordinary
							// properties entry evaluates a sub-instance, so its
							// change strands nothing here.
							childEvaluationLost =
								childEvaluationLost ||
								containsPatternProperties(subSchema, new Set(), root, memo.evalWalks)
						} else {
							// The entry object compiled unchanged, but an entry
							// that only references schemas ($ref) applies its
							// target at validation time: a relaxed target can
							// lose the property evaluations its
							// patternProperties performed, and the retained
							// unevaluatedProperties rule at this level then
							// forbids the key the dependent rule evaluated
							// (issue #547 review 4732328322). An ordinary
							// properties entry evaluates a sub-instance, so its
							// reference change strands nothing here.
							const refs: string[] = []
							collectRefPointers(subSchema, new Set(), refs)
							if (refs.length > 0 && !referencesUnchangedTargets(refs, root, depth, memo)) {
								childEvaluationLost =
									childEvaluationLost ||
									containsPatternProperties(subSchema, new Set(), root, memo.evalWalks)
							}
						}
					}
					defineOwnKey(compiled, name, compiledEntry)
				}
				defineOwnKey(result, key, compiled)
				continue
			}
		} else if (key === "items") {
			defineOwnKey(
				result,
				key,
				Array.isArray(value)
					? value.map((entry) => compileSchemaNode(entry, depth + 1, root, memo))
					: compileSchemaNode(value, depth + 1, root, memo),
			)
			continue
		} else if (key === "anyOf" || key === "oneOf" || key === "allOf" || key === "prefixItems") {
			if (Array.isArray(value)) {
				const compiledBranches = value.map((entry) => compileSchemaNode(entry, depth + 1, root, memo))
				const branchesChanged = compiledBranches.some((branch, index) => !deepEqualJson(branch, value[index]))
				// The evaluation-loss check runs PER BRANCH, not once per
				// applicator: a changed branch that carried patternProperties
				// lost the property evaluations that rule performed (review
				// 4725679723), a changed branch that carried contains loses
				// the item evaluations the same way (review 4726104165), and
				// an unchanged branch that only references schemas ($ref)
				// applies its targets at validation time, where a relaxed
				// target loses the evaluations its rules performed (review
				// 4728045839). The unchanged branch's own reference check
				// used to run only when NO branch changed, so a changed
				// sibling suppressed it and an unchanged reference branch
				// beside a changed one over-tightened the retained closed
				// rule (issue #547 review 4732328304). The oneOf relaxation
				// below keeps its whole-array target check.
				for (let index = 0; index < value.length; index++) {
					const branch = value[index]
					if (deepEqualJson(compiledBranches[index], branch)) {
						const refs: string[] = []
						collectRefPointers(branch, new Set(), refs)
						if (refs.length === 0 || referencesUnchangedTargets(refs, root, depth, memo)) {
							continue
						}
					}
					if (key === "prefixItems") {
						// A prefixItems ENTRY applies to the item at one
						// position: a rule inside it evaluates that item's
						// own sub-instances, never positions of the outer
						// array, so the entry's evaluation loss relaxes
						// nothing at this level (issue #547 round-11 review).
						// The same-instance branches (allOf, anyOf, oneOf)
						// apply to the outer instance and keep the
						// propagation.
						continue
					}
					childEvaluationLost =
						childEvaluationLost || containsPatternProperties(branch, new Set(), root, memo.evalWalks)
					childItemEvaluationLost =
						childItemEvaluationLost || containsContainsRule(branch, new Set(), root, memo.evalWalks)
				}
				let relaxed = key === "oneOf" && branchesChanged
				if (!relaxed && key === "oneOf") {
					// Branch objects unchanged, but branches that only
					// reference schemas ($ref) apply their targets at
					// validation time: a relaxed target makes every value
					// match several branches (issue #547 review 4716476940).
					const refs: string[] = []
					collectRefPointers(value, new Set(), refs)
					relaxed = refs.length > 0 && !referencesUnchangedTargets(refs, root, depth, memo)
				}
				if (relaxed) {
					// oneOf accepts exactly one alternative: compilation that
					// relaxed branch constraints (removed distinguishing
					// patterns) can make every value match several branches,
					// and oneOf would then accept nothing. The branches move
					// under the overlap-safe anyOf instead.
					relaxedOneOf = compiledBranches
				} else {
					defineOwnKey(result, key, compiledBranches)
				}
				continue
			}
		} else if (key === "not") {
			if (isRecord(value)) {
				const compiledChild = compileSchemaNode(value, depth + 1, root, memo)
				const childUnchanged = deepEqualJson(compiledChild, value)
				let targetsUnchanged = true
				if (childUnchanged) {
					// The child object compiled unchanged, but a child that
					// only references schemas ($ref) applies its targets at
					// validation time: the reference object being identical
					// does not make the negation behave identically (issue
					// #547 review 4716476940).
					const refs: string[] = []
					collectRefPointers(value, new Set(), refs)
					if (refs.length > 0) {
						targetsUnchanged = referencesUnchangedTargets(refs, root, depth, memo)
					}
				}
				if (childUnchanged && targetsUnchanged) {
					defineOwnKey(result, key, compiledChild)
				} else {
					// The negated predicate carried a rejected keyword: the
					// compiled child accepts every value, so a retained not
					// would reject every value (a tightening). Drop the
					// negation and keep the original rule as a hint.
					defineOwnKey(removed, "not", value)
				}
				continue
			}
		} else if (key === "if") {
			if (isRecord(value)) {
				// The compiled predicate stays in every case: a bare if
				// asserts nothing, so a changed predicate cannot tighten the
				// emitted schema, and the property evaluations it performs
				// keep reaching a retained unevaluatedProperties rule
				// (review 4725679712 - dropping the whole conditional
				// stranded a required key the original if evaluated). A
				// changed predicate puts the ORIGINAL conditional into the
				// hint, and the then/else branch below moves the branches
				// into the hint with it.
				defineOwnKey(result, key, compiledIf)
				if (conditionalRelaxed) {
					// The stripped predicate lost the evaluations its
					// patternProperties performed; the stranded
					// unevaluatedProperties rule relaxes below (review
					// 4726104161). value is schema.if and compiled above; the
					// original predicate travels into the hint beside its
					// branches.
					childEvaluationLost =
						childEvaluationLost || containsPatternProperties(value, new Set(), root, memo.evalWalks)
					// The compiled predicate drops the rejected contains rule,
					// so the item evaluations it performed leave with it and
					// the stranded unevaluatedItems rule relaxes below. items
					// survives in the compiled predicate, so only contains
					// counts here.
					childItemEvaluationLost =
						childItemEvaluationLost || containsContainsRule(value, new Set(), root, memo.evalWalks)
					defineOwnKey(removed, key, value)
				}
				continue
			}
		} else if (key === "then" || key === "else") {
			if (conditionalRelaxed) {
				// The branches belong to a relaxed conditional; they travel
				// into the hint with their if predicate. A dropped branch
				// evaluated the keys its own rules matched, and those
				// evaluations leave with it - the stranded
				// unevaluatedProperties rule relaxes below (review
				// 4726104161). A dropped branch that carried an item
				// evaluator loses the item evaluations the same way, and
				// the stranded unevaluatedItems rule relaxes below unless a
				// retained items covers the array (issue #547 round-7
				// review).
				childEvaluationLost = childEvaluationLost || isRecord(value)
				childItemEvaluationLost =
					childItemEvaluationLost ||
					(isRecord(value) && containsItemEvaluator(value, new Set(), root, memo.evalWalks))
				defineOwnKey(removed, key, value)
				continue
			}
			if (isRecord(value)) {
				const compiledBranch = compileSchemaNode(value, depth + 1, root, memo)
				// A kept branch whose compilation lost a patternProperties
				// rule lost the key evaluations that rule performed; the
				// stranded unevaluatedProperties rule relaxes below (review
				// 4726104161). The same kept branch can lose a contains
				// rule, whose item evaluations strand the retained
				// unevaluatedItems rule the same way (issue #547 review
				// 4732328331); items survives compilation, so only contains
				// counts here.
				const branchChanged = !deepEqualJson(compiledBranch, value)
				childEvaluationLost =
					childEvaluationLost ||
					(branchChanged && containsPatternProperties(value, new Set(), root, memo.evalWalks))
				childItemEvaluationLost =
					childItemEvaluationLost ||
					(branchChanged && containsContainsRule(value, new Set(), root, memo.evalWalks))
				defineOwnKey(result, key, compiledBranch)
				continue
			}
		} else if (key === "additionalProperties" || key === "propertyNames") {
			if (isRecord(value)) {
				defineOwnKey(result, key, compileSchemaNode(value, depth + 1, root, memo))
				continue
			}
		} else if (key === "unevaluatedProperties" || key === "unevaluatedItems") {
			if (isRecord(value)) {
				// A schema-valued unevaluated* rule is a schema: its rejected
				// keywords must compile like any other subschema, or the rule
				// ships them verbatim to the gateway (review 4725679716).
				// Boolean rules keep their place, and the relaxation blocks
				// below still see the compiled rule.
				defineOwnKey(result, key, compileSchemaNode(value, depth + 1, root, memo))
				continue
			}
		} else if (key === "$ref") {
			if (typeof value === "string") {
				// A direct "$ref" applies its target at validation time:
				// when that target lost a patternProperties (or contains)
				// rule, the evaluations the rule performed leave with it,
				// and a retained unevaluatedProperties (or unevaluatedItems)
				// restriction at this level then forbids values the original
				// accepted (issue #547 round-7 review). The reference itself
				// always stays; the relaxation blocks below decide.
				const refs: string[] = [value]
				if (!referencesUnchangedTargets(refs, root, depth, memo)) {
					// Cache by the RESOLVED target: the stable schema object
					// hits the walk cache across every reference to it.
					const target = resolveLocalRef(root, value)
					if (target.resolved) {
						childEvaluationLost =
							childEvaluationLost ||
							containsPatternProperties(target.target, new Set(), root, memo.evalWalks)
						childItemEvaluationLost =
							childItemEvaluationLost ||
							containsContainsRule(target.target, new Set(), root, memo.evalWalks)
					}
				}
			}
		}

		defineOwnKey(result, key, value)
	}

	if (relaxedOneOf) {
		// Sibling constraints apply together, never as alternatives: the
		// original anyOf stays untouched and the relaxed oneOf branches
		// become one separate allOf conjunct (issue #547 review
		// 4713747398). With no sibling combinator the branches keep the
		// anyOf position unchanged.
		const alternatives = { anyOf: relaxedOneOf }
		if (Array.isArray(result.anyOf) || Array.isArray(result.allOf)) {
			const existing = Array.isArray(result.allOf) ? (result.allOf as unknown[]) : []
			defineOwnKey(result, "allOf", [...existing, alternatives])
		} else {
			defineOwnKey(result, "anyOf", relaxedOneOf)
		}
	}

	// Removing patternProperties can strand keys that were legal only through
	// the pattern rules: a retained additionalProperties rule would leave the
	// object without any valid instance when the rule is false (issue #547
	// review 4712438380), and a retained unevaluatedProperties: false would
	// forbid a required property the original accepted (issue #547 review
	// 4716476950). A schema-valued rule keeps restricting the keys the pattern
	// rules never matched, and the removed pattern rules re-enter as its
	// alternatives, so a value the original accepted stays accepted (issue #547
	// review 4719336022). Ordinary closed objects keep their rule.
	if ("patternProperties" in removed && isRecord(removed.patternProperties)) {
		const patternRules: unknown[] = []
		let relocatable = true
		for (const rule of Object.values(removed.patternProperties)) {
			const abandon = { hit: false }
			const budget = { remaining: MAX_RELOCATION_NODES }
			const activeDepth = { count: 0 }
			const relocated = relocateMovedRefs(
				compileSchemaNode(rule, depth + 1, root, memo),
				root,
				depth,
				memo,
				new Set(),
				abandon,
				budget,
				activeDepth,
				false,
			)
			if (abandon.hit) {
				relocatable = false
				break
			}
			patternRules.push(relocated)
		}
		if (result.additionalProperties === false) {
			defineOwnKey(result, "additionalProperties", true)
		} else if (isRecord(result.additionalProperties)) {
			if (relocatable) {
				defineOwnKey(result, "additionalProperties", {
					anyOf: [result.additionalProperties, ...patternRules],
				})
			} else {
				// A pattern rule references itself through the removed
				// location, so the keys it evaluated are unknown: a retained
				// schema-valued rule could forbid a value the original
				// accepted, and the rule relaxes instead (issue #547 review
				// 6089521528).
				defineOwnKey(result, "additionalProperties", true)
			}
		}
		if (result.unevaluatedProperties === false) {
			defineOwnKey(result, "unevaluatedProperties", true)
		} else if (isRecord(result.unevaluatedProperties)) {
			if (relocatable) {
				defineOwnKey(result, "unevaluatedProperties", {
					anyOf: [result.unevaluatedProperties, ...patternRules],
				})
			} else {
				defineOwnKey(result, "unevaluatedProperties", true)
			}
		}
	}
	// The same annotation dependency on arrays: contains evaluated the items it
	// matched, so removing it strands a retained unevaluatedItems restriction
	// and forbids every item the original accepted (issue #547 review
	// 4719419428). A retained items still evaluates every remaining index, so
	// the restriction stays untouched in that position; a retained prefixItems
	// evaluates only its listed positions, so the contains-evaluated trailing
	// indices stay stranded and the restriction relaxes (issue #547 review
	// 4719935091).
	// Property evaluations can also be lost one level down: an allOf
	// branch that carried patternProperties loses the keys that rule
	// evaluated, and a retained unevaluatedProperties restriction at this
	// level then forbids a required property the original accepted (issue
	// #547 review 4725679723). The rule relaxes exactly like the
	// removed-rule case above. The same loss arrives through the
	// conditional: a dropped then/else branch or a stripped predicate
	// carried the evaluations (review 4726104161).
	if (childEvaluationLost) {
		if (result.unevaluatedProperties === false) {
			defineOwnKey(result, "unevaluatedProperties", true)
		} else if (isRecord(result.unevaluatedProperties)) {
			defineOwnKey(result, "unevaluatedProperties", true)
		}
	}

	// A changed child applicator branch that carried contains loses the
	// item evaluations that rule performed, exactly like a removed
	// contains at this level: the stranded unevaluatedItems restriction
	// relaxes through the same guard (review 4726104165).
	if (("contains" in removed || childItemEvaluationLost) && !("items" in result)) {
		if (result.unevaluatedItems === false) {
			defineOwnKey(result, "unevaluatedItems", true)
		} else if (isRecord(result.unevaluatedItems)) {
			// The contains rule re-enters as an alternative: the items it
			// evaluated stay accepted beside the retained restriction. A
			// boolean contains evaluates positions only, so the alternative
			// accepts any item. The same relocation applies to the moved
			// rule: the compiled document loses the contains location too
			// (issue #547 review 6089521528).
			const abandon = { hit: false }
			const budget = { remaining: MAX_RELOCATION_NODES }
			const activeDepth = { count: 0 }
			const relaxed = isRecord(removed.contains)
				? relocateMovedRefs(
						compileSchemaNode(removed.contains, depth + 1, root, memo),
						root,
						depth,
						memo,
						new Set(),
						abandon,
						budget,
						activeDepth,
						false,
					)
				: {}
			if (abandon.hit) {
				defineOwnKey(result, "unevaluatedItems", true)
			} else {
				defineOwnKey(result, "unevaluatedItems", { anyOf: [result.unevaluatedItems, relaxed] })
			}
		}
	}

	if (Object.keys(removed).length > 0) {
		const hint = describeRemovedConstraints(removed)
		const existing = result.description
		defineOwnKey(
			result,
			"description",
			typeof existing === "string" && existing.length > 0 ? `${existing}\n${hint}` : hint,
		)
	}

	let depthResults = memo.get(schema)
	if (!depthResults) {
		depthResults = new Map()
		memo.set(schema, depthResults)
	}
	depthResults.set(depth, result)
	return result
}

/**
 * Repairs the references the relocation budget left dangling: a pointer
 * that resolves in the original document but not in the compiled one is
 * inlined with its compiled target, and a pointer whose target
 * compilation rewrote (a closed rule relaxed false -> true) is inlined
 * with its declared target - path existence alone would keep a reference
 * to the flipped value (issue #547 round-11 review, MAJOR). Every repair
 * draws from one bounded budget. Draft 2020-12 applies a reference beside its sibling keywords,
 * so the siblings stay in place and the inlined target joins after the
 * existing allOf conjuncts (issue #547 review 4732328339); a bare
 * reference still returns the target directly. Literal values under
 * const, enum, default and examples are instance data, never schemas, and
 * pass through untouched in both walks (issue #547 review 4732328344),
 * while a schema-map entry named const still carries a schema. A pointer
 * the original never resolved stays verbatim - it was already broken, and
 * pass-through preserves the caller's document. The flag reports a
 * dangling pointer whose bounded repair abandoned, so the caller can fail
 * the conversion instead of shipping an unresolvable reference (issue
 * #547 round-7 review, MAJOR).
 */
function repairDanglingRefs(
	node: unknown,
	compiledRoot: unknown,
	originalRoot: unknown,
	depth: number,
	memo: SchemaCompileMemo,
	budget: { remaining: number },
	insideSchemaMap = false,
): { repaired: unknown; exhausted: boolean } {
	if (Array.isArray(node)) {
		let exhausted = false
		let changed = false
		const out: unknown[] = []
		for (const entry of node) {
			const inner = repairDanglingRefs(entry, compiledRoot, originalRoot, depth, memo, budget, insideSchemaMap)
			out.push(inner.repaired)
			changed = changed || inner.repaired !== entry
			exhausted = exhausted || inner.exhausted
		}
		return { repaired: changed ? out : node, exhausted }
	}
	if (!isRecord(node)) {
		return { repaired: node, exhausted: false }
	}
	if (typeof node.$ref === "string") {
		const ref: string = node.$ref
		const inOriginal = resolveLocalRef(originalRoot, ref)
		// Path existence is not enough: compilation can also REWRITE the
		// target's value at a surviving path (a closed rule relaxes
		// unevaluatedProperties false -> true), and a retained reference
		// applies the flipped target - a sibling not over it inverts and
		// rejects values the original accepted (issue #547 round-11
		// review, MAJOR). The pointer survives only when the compiled
		// target still equals the declared one; a rewritten target is
		// inlined with the declared one like a dangling pointer.
		const inCompiled = resolveLocalRef(compiledRoot, ref)
		const targetRewritten =
			inCompiled.resolved && inOriginal.resolved && !deepEqualJson(inCompiled.target, inOriginal.target)
		if (!inCompiled.resolved || targetRewritten) {
			if (inOriginal.resolved && budget.remaining > 0) {
				const abandon = { hit: false }
				const activeDepth = { count: 0 }
				budget.remaining -= 1
				const compiledTarget = Array.isArray(inOriginal.target)
					? inOriginal.target.map((entry) => compileSchemaNode(entry, depth + 1, originalRoot, memo))
					: compileSchemaNode(inOriginal.target, depth + 1, originalRoot, memo)
				const inlined = relocateMovedRefs(
					compiledTarget,
					originalRoot,
					depth,
					memo,
					new Set(),
					abandon,
					budget,
					activeDepth,
					false,
				)
				if (!abandon.hit) {
					// Draft 2020-12 applies a reference beside its sibling
					// keywords: the siblings stay in place and the inlined
					// target joins after the existing allOf conjuncts, so a
					// sibling const keeps asserting its value (issue #547
					// review 4732328339). A bare reference still returns the
					// target directly.
					const conjuncts: unknown[] = []
					const rest: Record<string, unknown> = {}
					let siblingsExhausted = false
					for (const [key, value] of Object.entries(node)) {
						if (key === "$ref") {
							continue
						}
						if (key === "allOf" && Array.isArray(value)) {
							for (const conjunct of value) {
								const inner = repairDanglingRefs(
									conjunct,
									compiledRoot,
									originalRoot,
									depth,
									memo,
									budget,
									false,
								)
								conjuncts.push(inner.repaired)
								siblingsExhausted = siblingsExhausted || inner.exhausted
							}
							continue
						}
						if (LITERAL_VALUE_KEYWORDS.has(key)) {
							defineOwnKey(rest, key, value)
							continue
						}
						const inner = repairDanglingRefs(
							value,
							compiledRoot,
							originalRoot,
							depth,
							memo,
							budget,
							entersSchemaMap(key, value),
						)
						defineOwnKey(rest, key, inner.repaired)
						siblingsExhausted = siblingsExhausted || inner.exhausted
					}
					conjuncts.push(inlined)
					if (Object.keys(rest).length === 0 && conjuncts.length === 1) {
						return { repaired: inlined, exhausted: siblingsExhausted }
					}
					const out: Record<string, unknown> = {}
					defineOwnKey(out, "allOf", conjuncts)
					for (const [key, value] of Object.entries(rest)) {
						defineOwnKey(out, key, value)
					}
					return { repaired: out, exhausted: siblingsExhausted }
				}
				return { repaired: node, exhausted: true }
			}
			return { repaired: node, exhausted: inOriginal.resolved }
		}
	}
	let exhausted = false
	let changed = false
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(node)) {
		// A literal-valued keyword carries instance data, not a schema: a
		// "$ref"-shaped value under const is asserted data and never
		// resolves, so both walks skip it at schema positions (issue #547
		// review 4732328344). Inside a name-to-schema map the keys are
		// names, and an entry named const still carries a schema.
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			defineOwnKey(out, key, value)
			continue
		}
		const inner = repairDanglingRefs(
			value,
			compiledRoot,
			originalRoot,
			depth,
			memo,
			budget,
			insideSchemaMap ? false : entersSchemaMap(key, value),
		)
		defineOwnKey(out, key, inner.repaired)
		changed = changed || inner.repaired !== value
		exhausted = exhausted || inner.exhausted
	}
	return { repaired: changed ? out : node, exhausted }
}

/**
 * Compiles a tool's `parameters` schema into the dialect DeepSeek accepts:
 * gateway-rejected keywords are removed and re-encoded into descriptions, the
 * declared `required` arrays are preserved untouched (optionality stays
 * optional), and no satisfiable schema compiles into an unsatisfiable one.
 * Pure: the input schema is left untouched.
 */
export function compileToolParametersForDeepSeek(schema: unknown): unknown {
	// Finished compilations are shared with the repair walk below, so the
	// predicate checks and the retained-reference inlining compile each
	// target once per depth (issue #547 review 4719419419).
	const memo = new WeakMap<object, Map<number, unknown>>() as SchemaCompileMemo
	memo.evalWalks = {
		patternProperties: new WeakMap(),
		contains: new WeakMap(),
		itemEvaluator: new WeakMap(),
	}
	const compiled = compileSchemaNode(schema, 0, schema, memo)
	// References OUTSIDE the moved rules - a retained property's pointer
	// through the removed patternProperties location, for example - do not
	// pass through the relocation walk: compilation deletes that location
	// and the pointer dangles (issue #547 review 4725679720). The same
	// relocation walk repairs them: a pointer that only resolves through a
	// removed location is inlined with its compiled target, and pointers
	// whose compiled targets still equal the declared ones stay verbatim - a
	// target compilation rewrote (a closed rule relaxed false -> true) is
	// inlined with the declared value instead (round-11 review, MAJOR).
	// Budget exhaustion stops
	// the walk before it may have reached every retained pointer, so the
	// dangling leftovers are repaired by a second bounded pass - and when
	// even that budget abandons, the conversion fails with a clear error
	// before the request is sent: the request must not carry a reference
	// the gateway cannot resolve (issue #547 round-7 review, MAJOR).
	const abandon = { hit: false }
	const budget = { remaining: MAX_RELOCATION_NODES }
	const activeDepth = { count: 0 }
	const repaired = relocateMovedRefs(compiled, schema, 0, memo, new Set(), abandon, budget, activeDepth, false)
	if (!abandon.hit) {
		return repaired
	}
	const repair = repairDanglingRefs(repaired, repaired, schema, 0, memo, { remaining: MAX_RELOCATION_NODES }, false)
	if (repair.exhausted) {
		throw new Error(
			"DeepSeek tool dialect: the schema is too large to repair every reference the compilation left dangling; refusing to send a tool with an unresolvable $ref",
		)
	}
	return repair.repaired
}
