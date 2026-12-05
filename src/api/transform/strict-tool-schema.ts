const UNSUPPORTED_STRICT_SCHEMA_KEYWORDS = new Set([
	"pattern",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"maxItems",
	"uniqueItems",
	"contains",
	"minContains",
	"maxContains",
	"minProperties",
	"maxProperties",
])

const SUPPORTED_MIN_ITEMS = new Set<unknown>([0, 1])
const SUPPORTED_STRING_FORMATS = new Set<unknown>([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"uri",
	"ipv4",
	"ipv6",
	"uuid",
])

const SCHEMA_MAP_KEYWORDS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"])
const SCHEMA_LIST_KEYWORDS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"])
const SCHEMA_VALUE_KEYWORDS = new Set([
	"items",
	"additionalItems",
	"unevaluatedItems",
	"unevaluatedProperties",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
])

// Literal-valued keywords carry instance data: a "$ref"-shaped string inside
// them is a value a caller asserts against, never a document location, so
// the relocation rewrite must not touch references there. The rule applies
// at SCHEMA positions only: inside properties, $defs and the other
// name-to-schema maps the keys are names, so a property named "const" is a
// schema and its references are relocated like any other (review
// 4726104168).
const LITERAL_VALUE_KEYWORDS = new Set(["const", "enum", "default", "examples"])

// One recorded oneOf relocation: the relaxed branches left
// `<path>/oneOf`, so a pointer naming the old location is rewritten to
// the location the branches now occupy (review 4725679725).
type RefRelocation = { oldPrefix: string; newPrefix: string }

// Facts the strip pass accumulates across the whole document: the recorded
// oneOf relocations and the decoded pointer paths of every node whose
// stripped form differs from its input. A "$ref" applies its target schema
// at validation time, so a predicate whose own object is unchanged can
// still tighten when a reached target changed (review 4726104174). The
// measuring pass runs first with every reference-aware decision kept, and
// the deciding pass consults its complete sets - document order makes the
// running set incomplete for decisions (a predicate under properties can
// reach a target under $defs that strips later in the same walk).
type StripFacts = {
	relocations: RefRelocation[]
	changedPaths: string[][]
	// Paths of the nodes whose conditional dropped an evaluating branch:
	// the loss travels to enclosing closures through same-instance
	// applicators (reachesThroughAllOfHops), because a conjunct applies
	// at the same instance location (review 4728045852).
	lostEvaluations: { path: string[]; kind: "properties" | "items" }[]
	measuredChangedPaths?: string[][]
	measuredRelocations?: RefRelocation[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

// JSON Pointer (RFC 6901) escapes "~" as "~0" and "/" as "~1": a recorded
// relocation prefix must be written the same way a reference in the
// document names the location, or the prefix never matches (review
// 4726104169).
function escapePointerToken(token: string): string {
	return token.replace(/~/g, "~0").replace(/\//g, "~1")
}

// Splits a "#/..." pointer into decoded segments. RFC 6901 section 6
// percent-decodes the whole fragment BEFORE the pointer is classified, so
// a fully-encoded spelling ("#%2F$defs%2FChoice") names the same target
// as the raw form and a "%2F"-encoded slash separates tokens exactly like
// the raw "/" it encodes ("#/$defs%2FChoice" and "#/$defs/Choice" name
// the same target); the JSON Pointer "~" escapes then unescape per token,
// so "~1" inside a token stays a literal slash. A fragment that decodes
// to a plain name (an "$anchor" form) and a fragment with a malformed
// percent-escape are not pointers: both keep their raw form.
export function decodePointerSegments(ref: string): string[] | undefined {
	if (!ref.startsWith("#")) {
		return undefined
	}
	let fragment = ref.slice(1)
	try {
		fragment = decodeURIComponent(fragment)
	} catch {
		// A malformed percent-escape keeps the raw fragment.
	}
	if (!fragment.startsWith("/")) {
		return undefined
	}
	return fragment
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
}

// The strip pass builds document paths from the same escaped tokens, so a
// recorded path decodes with the same rule; the root path is "#".
function decodePathSegments(path: string): string[] {
	if (path === "#") {
		return []
	}
	return decodePointerSegments(path) ?? []
}

// The inverse of decodePointerSegments for one segment: JSON Pointer "~"
// escapes apply to the decoded name, percent-encoding applies to the wire
// form, so encoding un-escapes in the opposite order (RFC 6901 section 6).
// Characters that are legal in a URI fragment stay raw (A-Za-z0-9 and the
// RFC 3986 sub-delims plus ":@"), so plain names emit unchanged; "%",
// whitespace, "#", quotes and non-ASCII are percent-encoded so the
// decoder's decodeURIComponent round-trips the original name
// (review 4726391009). Exported for the wrap rewrite in base-provider.ts,
// which emits the same valid fragment form.
export function encodePointerSegment(segment: string): string {
	const escaped = segment.replace(/~/g, "~0").replace(/\//g, "~1")
	return escaped.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@]/gu, (ch) => {
		try {
			return encodeURIComponent(ch)
		} catch {
			// A lone surrogate cannot be percent-encoded; it stays raw and
			// the decoder's malformed-escape fallback keeps it verbatim.
			return ch
		}
	})
}

// True when refSegments names relocation's old location or a position under
// it: both sides arrive decoded, so a reference written percent-encoded
// ("#/$defs/A%20B/oneOf/0") matches a recorded prefix that carries the raw
// name (review 4726391009).
function relocationMatches(refSegments: string[], oldSegments: string[]): boolean {
	if (refSegments.length < oldSegments.length) {
		return false
	}
	return oldSegments.every((segment, index) => refSegments[index] === segment)
}

// The declared-space path of a path in the STRIPPED output: the recorded
// relocations name declared locations, so an emitted hop into a moved
// rule ("anyOf", or an "allOf" conjunct's "anyOf") consumes the
// relocation's new tail and re-expands the declared one - an embedded
// "$id" resource the strip relocated resolves its fragments at an emitted
// path that names nothing in the declared schema (review 4732167564). A
// path with no crossing keeps its segments.
function declaredPathOfEmitted(emitted: string[], relocations: RefRelocation[]): string[] {
	const declared: string[] = []
	let index = 0
	while (index < emitted.length) {
		let matched = false
		for (const relocation of relocations) {
			const oldSegments = decodePathSegments(relocation.oldPrefix)
			const newSegments = decodePathSegments(relocation.newPrefix)
			if (oldSegments.length <= declared.length) {
				continue
			}
			if (!oldSegments.every((segment, i) => i >= declared.length || segment === declared[i])) {
				continue
			}
			const newTail = newSegments.slice(declared.length)
			if (newTail.length === 0 || !newTail.every((segment, i) => emitted[index + i] === segment)) {
				continue
			}
			declared.push(...oldSegments.slice(declared.length))
			index += newTail.length
			matched = true
			break
		}
		if (!matched) {
			declared.push(emitted[index])
			index += 1
		}
	}
	return declared
}
// The local fragment a decoded declared path serializes to: an empty path
// is the document ROOT, whose fragment is "#", never "#/" - the
// slashless root form re-decodes to no segments, while "#/" decodes to a
// phantom empty segment that matches neither a relocation prefix nor a
// node, so a root "$id" resource keeps its relocation and repair lookups
// working (review 4732432596).
function declaredFragmentOf(segments: string[]): string {
	return segments.length === 0 ? "#" : `#/${segments.map(encodePointerSegment).join("/")}`
}

/**
 * Explicit own-property creation: a schema key like "__proto__" (legal in
 * JSON and produced by JSON.parse as an own property) must become an own
 * data property of the rebuilt copy, never a prototype change - a plain
 * assignment invokes the inherited setter and silently drops the entry
 * (review 4726391002).
 */
function defineOwnKey(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

// Applicators whose subschemas apply at the SAME instance location: an
// evaluation found through them counts for this level's closures, while
// a rule under properties or items applies to a child value and must not
// count here (review 4732167557).
const SAME_INSTANCE_APPLICATORS = new Set(["allOf", "anyOf", "oneOf", "if", "then", "else", "dependentSchemas"])

// Whether a subtree evaluates object keys through properties,
// patternProperties or a supplied unevaluatedProperties rule AT THIS
// instance location: a dropped conditional branch that did takes those
// evaluations with it, so a retained unevaluatedProperties rule at the
// conditional's level would forbid a value the original accepted (review
// 4726391005). Literal data under const, enum, default and examples is
// not a schema - keys named "properties" inside it are asserted values,
// not rules - so the walk skips those keywords outside name-to-schema
// maps (review 4728409058). The walk descends only through same-instance
// applicators: a nested rule under properties or items evaluates a CHILD
// value, and counting it here would relax a closure the original kept
// closed (review 4732167557).
function carriesPropertyEvaluation(value: unknown, insideSchemaMap = false, seen: Set<unknown> = new Set()): boolean {
	if (Array.isArray(value)) {
		return value.some((entry) => carriesPropertyEvaluation(entry, insideSchemaMap, seen))
	}
	if (!isRecord(value) || seen.has(value)) {
		return false
	}
	seen.add(value)
	if ("properties" in value || "patternProperties" in value) {
		return true
	}
	// An unevaluatedProperties rule inside the branch evaluates keys too:
	// true evaluates every key and a schema object evaluates the keys it
	// applies to, while false accepts nothing (review 4729339483).
	const unevaluated = value.unevaluatedProperties
	if (unevaluated === true || isRecord(unevaluated)) {
		return true
	}
	for (const [key, entry] of Object.entries(value)) {
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			continue
		}
		if (insideSchemaMap) {
			// The keys of a name-to-schema map are names: every entry is
			// a schema that applies at this same instance location.
			if (carriesPropertyEvaluation(entry, false, seen)) {
				return true
			}
			continue
		}
		if (!SAME_INSTANCE_APPLICATORS.has(key)) {
			continue
		}
		if (carriesPropertyEvaluation(entry, key === "dependentSchemas", seen)) {
			return true
		}
	}
	return false
}

// Whether a subtree evaluates array items through items, prefixItems,
// additionalItems, contains or a supplied unevaluatedItems rule AT THIS
// instance location: a dropped conditional branch that did takes those
// evaluations with it, so a retained unevaluatedItems rule at the
// conditional's level would forbid an item the original accepted (reviews
// 4728045848, 4729339483). The literal-keyword skip and the
// same-instance-only descent follow the property detector (reviews
// 4728409058, 4732167557): an "items" rule under "properties" evaluates
// the child value of that property, never the array itself.
function carriesItemEvaluation(value: unknown, insideSchemaMap = false, seen: Set<unknown> = new Set()): boolean {
	if (Array.isArray(value)) {
		return value.some((entry) => carriesItemEvaluation(entry, insideSchemaMap, seen))
	}
	if (!isRecord(value) || seen.has(value)) {
		return false
	}
	seen.add(value)
	if ("items" in value || "prefixItems" in value || "additionalItems" in value || "contains" in value) {
		return true
	}
	const unevaluated = value.unevaluatedItems
	if (unevaluated === true || isRecord(unevaluated)) {
		return true
	}
	for (const [key, entry] of Object.entries(value)) {
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			continue
		}
		if (insideSchemaMap) {
			// The keys of a name-to-schema map are names: every entry is
			// a schema that applies at this same instance location.
			if (carriesItemEvaluation(entry, false, seen)) {
				return true
			}
			continue
		}
		if (!SAME_INSTANCE_APPLICATORS.has(key)) {
			continue
		}
		if (carriesItemEvaluation(entry, key === "dependentSchemas", seen)) {
			return true
		}
	}
	return false
}

// True when the loss path reaches here through same-instance applicators
// only: every hop between this node and the conditional is an allOf
// branch - allOf applies at the same instance location, so its
// evaluations contribute to this level's closures, while a properties or
// items hop applies at another instance and its evaluations do not
// (review 4728045852).
function reachesThroughAllOfHops(here: string[], lost: string[]): boolean {
	if (lost.length < here.length + 2 || (lost.length - here.length) % 2 !== 0) {
		return false
	}
	for (let index = here.length; index < lost.length; index += 2) {
		if (lost[index] !== "allOf") {
			return false
		}
	}
	return here.every((segment, index) => lost[index] === segment)
}

// True when one decoded path equals the other or sits inside it: a
// reference is affected by a change at its own location or at any
// ancestor or descendant of it.
function segmentsOverlap(a: string[], b: string[]): boolean {
	const shared = Math.min(a.length, b.length)
	for (let index = 0; index < shared; index++) {
		if (a[index] !== b[index]) {
			return false
		}
	}
	return true
}

function entersSchemaMap(key: string, value: unknown): boolean {
	return SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)
}

// Collects every local "$ref" pointer mentioned anywhere inside a subtree,
// visiting schema positions only: a "$ref" inside a literal-valued keyword
// is the asserted value, not a reference, and an entry named after a
// literal keyword inside a name-to-schema map still carries a schema
// (review 4726104168).
function collectLocalRefs(value: unknown, insideSchemaMap: boolean, out: string[]): void {
	if (Array.isArray(value)) {
		for (const entry of value) {
			collectLocalRefs(entry, insideSchemaMap, out)
		}
		return
	}
	if (!isRecord(value)) {
		return
	}
	if (typeof value.$ref === "string") {
		out.push(value.$ref)
	}
	for (const [key, entry] of Object.entries(value)) {
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			continue
		}
		collectLocalRefs(entry, insideSchemaMap ? false : entersSchemaMap(key, entry), out)
	}
}

// True when a subtree mentions a "$ref" at a schema position: the
// referenced target applies at validation time, so a static evaluation
// cannot establish the subtree's acceptance (review 4729339446).
export function mentionsSchemaRef(value: unknown): boolean {
	const refs: string[] = []
	collectLocalRefs(value, false, refs)
	return refs.length > 0
}

// True when the reference points at a changed location: its target moved
// under a recorded relocation or a changed node sits at, above or below
// the target (review 4726104174).
function refReachesChangedTarget(ref: string, facts: StripFacts): boolean {
	const segments = decodePointerSegments(ref)
	if (segments === undefined) {
		return false
	}
	const changedPaths = facts.measuredChangedPaths ?? facts.changedPaths
	const relocations = facts.measuredRelocations ?? facts.relocations
	for (const changed of changedPaths) {
		if (segmentsOverlap(segments, changed)) {
			return true
		}
	}
	for (const relocation of relocations) {
		if (segmentsOverlap(segments, decodePathSegments(relocation.oldPrefix))) {
			return true
		}
	}
	return false
}

function subtreeReachesChangedTarget(value: unknown, facts: StripFacts): boolean {
	const refs: string[] = []
	collectLocalRefs(value, false, refs)
	return refs.some((ref) => refReachesChangedTarget(ref, facts))
}

// Resolves decoded pointer segments to the node they name, or undefined
// when a hop is missing.
function nodeAtSegments(root: unknown, segments: string[]): unknown {
	let node: unknown = root
	for (const segment of segments) {
		if (Array.isArray(node)) {
			if (!/^(0|[1-9][0-9]*)$/.test(segment) || Number(segment) >= node.length) {
				return undefined
			}
			node = node[Number(segment)]
			continue
		}
		if (!isRecord(node) || !Object.prototype.hasOwnProperty.call(node, segment)) {
			return undefined
		}
		node = node[segment]
	}
	return node
}

/**
 * Structural equality for stripped-vs-original schema nodes: stripping
 * rebuilds nodes in input key order and appends a description only when it
 * removed keywords, so an unchanged node serializes identically.
 */
function deepEqualJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

function isUnsupportedKeyword(key: string, value: unknown): boolean {
	if (UNSUPPORTED_STRICT_SCHEMA_KEYWORDS.has(key)) {
		return true
	}
	if (key === "minItems") {
		return !SUPPORTED_MIN_ITEMS.has(value)
	}
	if (key === "format") {
		return !SUPPORTED_STRING_FORMATS.has(value)
	}
	if (key === "additionalProperties") {
		return value !== false
	}
	return false
}

/**
 * Rewrites every local pointer that names a relocated oneOf location to the
 * location the branches occupy after the relaxation. Matching compares
 * DECODED pointer segments, so a reference written percent-encoded matches
 * the same location a raw name records, and the rewritten pointer is
 * re-encoded per segment - but only once a relocation matched: an
 * unrelated reference keeps its declared form verbatim, so an
 * already-broken encoded pointer is not silently normalized (review
 * 4729339490). Matching is segment-boundary exact, so "#/$defs/a" does not
 * collide with a property named with the same prefix, and the longest
 * prefix applies first - relocations arrive pre-sorted once per strip.
 * Every matching relocation applies: nested moves compose, an ancestor
 * move rewriting the updated segments of an inner move, because the
 * emitted schema only has the outermost new location (review 4728045843).
 * A relocation applies only inside the resource that owns the moved rule:
 * a subtree with its own "$id" resolves its fragments against itself, so a
 * root-recorded move never rewrites a reference of an embedded resource
 * (review 4729339486). Literal values under const, enum, default and
 * examples stay verbatim at schema positions; entries of a name-to-schema
 * map are schemas and their references relocate with everything else
 * (review 4726104168).
 */
function rewriteRelocatedRefs(
	node: unknown,
	relocations: RefRelocation[],
	path = "#",
	resourceEmitted = "#",
	resourceDeclared = "#",
	insideSchemaMap = false,
): unknown {
	if (relocations.length === 0) {
		return node
	}
	if (Array.isArray(node)) {
		return node.map((entry, index) =>
			rewriteRelocatedRefs(
				entry,
				relocations,
				`${path}/${index}`,
				resourceEmitted,
				resourceDeclared,
				insideSchemaMap,
			),
		)
	}
	if (!isRecord(node)) {
		return node
	}
	// A subtree carrying its own "$id" starts an embedded schema resource:
	// its fragments resolve against that subtree, so the resource base
	// changes here (review 4729339486). The resource keeps BOTH paths:
	// the emitted path it occupies in the stripped output and the
	// declared path the relocation records name - the two diverge once an
	// enclosing move relocates the resource itself (review 4732167564).
	const base = typeof node.$id === "string" ? path : resourceEmitted
	const declaredBase =
		typeof node.$id === "string"
			? declaredFragmentOf(declaredPathOfEmitted(decodePathSegments(path), relocations))
			: resourceDeclared
	const result: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(node)) {
		if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
			defineOwnKey(result, key, value)
			continue
		}
		if (key === "$ref" && typeof value === "string" && value.startsWith("#")) {
			let ref = value
			const refSegments = decodePointerSegments(ref)
			if (refSegments !== undefined) {
				const declaredSegments = decodePathSegments(declaredBase)
				let segments = refSegments
				let matched = false
				for (const relocation of relocations) {
					const oldSegments = decodePathSegments(relocation.oldPrefix)
					// The move applies only when its old location lies
					// inside this reference's own resource, compared in
					// DECLARED space: the records name the declared
					// locations, while the resource the strip moved sits
					// at a different emitted path. The match then
					// compares the segments relative to the declared
					// resource root, still boundary-exact.
					if (!relocationMatches(oldSegments, declaredSegments)) {
						continue
					}
					const relativeOld = oldSegments.slice(declaredSegments.length)
					if (!relocationMatches(segments, relativeOld)) {
						continue
					}
					matched = true
					// The new location's segments relative to the
					// resource's DECLARED path plus the untouched decoded
					// tail, re-encoded as a fragment: the pointer keeps
					// naming the same in-resource target constraint after
					// the move, and the emitted resource base resolves it
					// at the location the strip produced (reviews
					// 4726391009, 4732167564).
					segments = [
						...decodePathSegments(relocation.newPrefix).slice(declaredSegments.length),
						...segments.slice(relativeOld.length),
					]
				}
				if (matched) {
					ref = `#/${segments.map(encodePointerSegment).join("/")}`
				}
			}
			defineOwnKey(result, key, ref)
			continue
		}
		defineOwnKey(
			result,
			key,
			rewriteRelocatedRefs(
				value,
				relocations,
				`${path}/${escapePointerToken(key)}`,
				base,
				declaredBase,
				insideSchemaMap ? false : entersSchemaMap(key, value),
			),
		)
	}
	return result
}

/**
 * Every surviving local pointer must name a location the emitted schema
 * still has. Stripping removes whole subtrees (a changed `not`, the
 * branches of a changed conditional, an unsupported `contains`), and a
 * pointer naming a removed location would dangle - the oneOf relocation
 * rewrite cannot repair a deletion (review 4726104178). A pointer that
 * resolved in the declared schema but resolves nowhere in the stripped
 * document is dropped: the node keeps its remaining keywords and records
 * the repair in its description. A plain-name fragment gets the same
 * repair when its "$anchor" target was stripped, tracked per schema
 * resource (review 4729339494). Inlining the removed target is not an
 * option - its stripped form does not exist (the branch was never
 * stripped) or would re-tighten the referencing position - and keeping its
 * original form would ship the forbidden keyword the strict endpoint
 * rejects, so the maximally permissive empty schema is the only
 * relaxation-only repair. A pointer that never resolved in the declared
 * schema was already broken and stays untouched.
 */
function inlineUnresolvableRefs(
	node: unknown,
	strippedRoot: unknown,
	declaredRoot: unknown,
	relocations: RefRelocation[],
	insideSchemaMap = false,
): unknown {
	const declaredAnchors = collectAnchorsByResource(declaredRoot)
	const strippedAnchors = collectAnchorsByResource(strippedRoot)
	const walk = (
		value: unknown,
		insideSchemaMap: boolean,
		path: string,
		resourceEmitted: string,
		resourceDeclared: string,
	): unknown => {
		if (Array.isArray(value)) {
			return value.map((entry, index) =>
				walk(entry, insideSchemaMap, `${path}/${index}`, resourceEmitted, resourceDeclared),
			)
		}
		if (!isRecord(value)) {
			return value
		}
		// A subtree carrying its own "$id" starts an embedded schema
		// resource: pointer and plain-name fragments inside it resolve
		// against that subtree, so the resource base changes here. The
		// resource keeps both paths - emitted and declared - because a
		// resource the strip moved resolves its fragments in the emitted
		// tree while the declared target lookups follow the declared
		// path (review 4732167564).
		const base = typeof value.$id === "string" ? path : resourceEmitted
		const declaredBase =
			typeof value.$id === "string"
				? declaredFragmentOf(declaredPathOfEmitted(decodePathSegments(path), relocations))
				: resourceDeclared
		const result: Record<string, unknown> = {}
		let droppedRef: string | undefined
		for (const [key, entry] of Object.entries(value)) {
			if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
				result[key] = entry
				continue
			}
			if (!insideSchemaMap && key === "$ref" && typeof entry === "string" && entry.startsWith("#")) {
				const segments = decodePointerSegments(entry)
				if (segments !== undefined) {
					// The pointer resolves against the reference's OWN
					// resource in the EMITTED tree, while the declared
					// existence check looks the resource up at its
					// DECLARED path: a fragment of an embedded "$id"
					// resource never consults the document root (review
					// 4729339486), and a moved resource's emitted path
					// names nothing in the declared schema (review
					// 4732167564).
					const resourceSegments = decodePathSegments(base)
					const declaredSegments = decodePathSegments(declaredBase)
					const strippedScope = nodeAtSegments(strippedRoot, resourceSegments)
					const declaredScope = nodeAtSegments(declaredRoot, declaredSegments)
					const brokenByStrip =
						strippedScope !== undefined &&
						declaredScope !== undefined &&
						nodeAtSegments(strippedScope, segments) === undefined &&
						nodeAtSegments(declaredScope, segments) !== undefined
					if (brokenByStrip) {
						droppedRef = entry
						continue
					}
				} else if (anchorBrokenByStrip(entry, declaredBase, base, declaredAnchors, strippedAnchors)) {
					// A plain-name fragment whose "$anchor" traveled out
					// with a stripped branch: the same relaxation-only
					// repair as a pointer into a removed subtree
					// (review 4729339494).
					droppedRef = entry
					continue
				}
				result[key] = entry
				continue
			}
			// Own-property creation: a schema key like "__proto__" must stay an
			// own data property of the rebuilt copy - a plain assignment
			// invokes the inherited setter and silently drops the entry
			// (review 4726391002).
			defineOwnKey(
				result,
				key,
				walk(
					entry,
					insideSchemaMap ? false : entersSchemaMap(key, entry),
					`${path}/${escapePointerToken(key)}`,
					base,
					declaredBase,
				),
			)
		}
		if (droppedRef !== undefined) {
			const note = `Unresolvable reference ${droppedRef} removed (its target was stripped)`
			result.description =
				typeof result.description === "string" && result.description.length > 0
					? `${result.description}\n\n${note}`
					: note
		}
		return result
	}
	return walk(node, insideSchemaMap, "#", "#", "#")
}

// True when a plain-name fragment names an "$anchor" the declared schema
// carried in this resource and the stripped schema no longer does: the
// strip removed the anchor's defining branch. A name still present, or one
// the declared schema never carried, keeps the reference untouched.
function anchorBrokenByStrip(
	ref: string,
	declaredResourcePath: string,
	emittedResourcePath: string,
	declaredAnchors: Map<string, Set<string>>,
	strippedAnchors: Map<string, Set<string>>,
): boolean {
	const name = ref.slice(1)
	// The declared schema records the anchor under the resource's
	// DECLARED path and the stripped schema under its EMITTED path: the
	// two diverge for a resource an enclosing move relocated (review
	// 4732167564).
	return (
		declaredAnchors.get(declaredResourcePath)?.has(name) === true &&
		strippedAnchors.get(emittedResourcePath)?.has(name) !== true
	)
}

// Collects the "$anchor" names of every schema resource, keyed by the
// resource's document path: a subtree with its own "$id" owns the anchors
// inside it, so a reference repairs only within the resource that declared
// its target (review 4729339494). Literal data under the literal-valued
// keywords is not a schema and carries no anchors.
function collectAnchorsByResource(root: unknown): Map<string, Set<string>> {
	const anchors = new Map<string, Set<string>>()
	const visit = (node: unknown, path: string, resourcePath: string, insideSchemaMap: boolean): void => {
		if (Array.isArray(node)) {
			node.forEach((entry, index) => visit(entry, `${path}/${index}`, resourcePath, insideSchemaMap))
			return
		}
		if (!isRecord(node)) {
			return
		}
		if (typeof node.$anchor === "string") {
			let names = anchors.get(resourcePath)
			if (names === undefined) {
				names = new Set()
				anchors.set(resourcePath, names)
			}
			names.add(node.$anchor)
		}
		const base = typeof node.$id === "string" ? path : resourcePath
		for (const [key, entry] of Object.entries(node)) {
			if (!insideSchemaMap && LITERAL_VALUE_KEYWORDS.has(key)) {
				continue
			}
			visit(
				entry,
				`${path}/${escapePointerToken(key)}`,
				base,
				insideSchemaMap ? false : entersSchemaMap(key, entry),
			)
		}
	}
	visit(root, "#", "#", false)
	return anchors
}

/**
 * Removes constraints that Anthropic and Bedrock reject for strict tool use.
 * Removed constraints are retained in descriptions so models can still follow them.
 * An unsupported additionalProperties value becomes false, because strict mode
 * requires additionalProperties: false on every object schema. A oneOf whose
 * alternatives lost their distinguishing constraints moves under anyOf, so
 * values that matched exactly one original alternative stay accepted, and
 * every pointer that named the old oneOf location is rewritten to the new
 * one (review 4725679725). A oneOf reached through a `not` keeps its
 * position: under anyOf the negated predicate would match every value and
 * the negation would reject values the original accepted (issue #547 review
 * 4719419437). The negation context carries through the schema-map keywords
 * too, so a oneOf under properties, $defs, definitions, patternProperties or
 * dependentSchemas inside a `not` keeps its position as well (round 7
 * outside-diff comment). A nested `not` flips the context back (negation
 * parity). A `not` whose own subtree lost a keyword is dropped outside a
 * negation context: the stripped branches match values the original
 * branches did not, and a retained negation would reject a value the
 * original accepted (review 4725679664) - the removal is recorded in the
 * description. A conditional whose if predicate lost a keyword keeps the
 * stripped predicate but loses its then/else branches outside a negation
 * context: the stripped predicate selects the other branch for values the
 * original rejected, and a retained branch would reject values the original
 * schema accepted (review 4725679729); a bare if asserts nothing, so the
 * retained predicate is annotation only. A dropped branch that evaluated
 * keys through its properties or patternProperties rules relaxes a
 * retained unevaluatedProperties rule, which would otherwise forbid a
 * value the original accepted (review 4726391005).
 */
export function stripUnsupportedStrictKeywords(schema: unknown, insideNot = false): unknown {
	// Pass one measures: the same strip with every reference-aware decision
	// kept, so the changed-path set is complete before any decision is made.
	const measured: StripFacts = { relocations: [], changedPaths: [], lostEvaluations: [] }
	stripNode(schema, insideNot, "#", measured)
	const facts: StripFacts = {
		relocations: [],
		changedPaths: [],
		lostEvaluations: [],
		measuredChangedPaths: measured.changedPaths,
		measuredRelocations: measured.relocations,
	}
	const result = stripNode(schema, insideNot, "#", facts)
	// A relocated oneOf's old pointer positions are gone from the document:
	// a reference naming one would dangle, so the surviving pointers are
	// rewritten once the whole strip has recorded every relocation. The
	// rewrite matches decoded segments with the longest decoded prefix
	// first: one sort per strip, not per reference (reviews 4726391009,
	// 4726390984). The same records feed the declared-path lookups of the
	// rewrite and the repair pass (review 4732167564).
	const relocations = [...facts.relocations]
		.map((relocation, index) => ({ relocation, depth: decodePathSegments(relocation.oldPrefix).length, index }))
		.sort((a, b) => b.depth - a.depth || a.index - b.index)
		.map((entry) => entry.relocation)
	const rewritten = rewriteRelocatedRefs(result, relocations)
	// The relocation rewrite repairs pointers into moved rules; pointers
	// into REMOVED subtrees need their own repair pass (review 4726104178).
	// Nothing was removed when no node changed, so an unchanged document
	// returns untouched.
	return facts.changedPaths.length === 0
		? rewritten
		: inlineUnresolvableRefs(rewritten, rewritten, schema, relocations)
}

function stripNode(schema: unknown, insideNot: boolean, path: string, facts: StripFacts): unknown {
	if (!isRecord(schema)) {
		return schema
	}
	// The measuring pass (no measured sets attached) keeps every
	// reference-aware form; the deciding pass consults the measured sets.
	const deciding = facts.measuredChangedPaths !== undefined

	const result: Record<string, unknown> = {}
	const removed: Record<string, unknown> = {}
	let relaxedOneOf: unknown[] | undefined
	const oneOfRelocated: { path: string }[] = []

	// The conditional decision is computed before the key loop so it cannot
	// depend on key order (the same single-compile rule the dialect
	// compiler applies, issue #547 review 4713747391). A predicate that
	// only references schemas applies its targets at validation time, so a
	// changed target behind its $refs selects the other branch exactly like
	// a directly stripped predicate does (review 4726104174).
	const compiledIf = isRecord(schema.if) ? stripNode(schema.if, insideNot, `${path}/if`, facts) : undefined
	// Drop decisions that can depend on a $ref-reached change are made AFTER
	// the key loop: a predicate under properties can reach a target under
	// $defs that strips later in the same loop, and the changed-path set is
	// only complete once every key has been visited (review 4726104174).
	const pendingNotDrops: { key: string; original: unknown; stripped: unknown }[] = []
	const conditionalBranches: { key: string; original: unknown }[] = []
	let ifOriginal: unknown
	let hasIf = false
	let pendingOneOf: { original: unknown[]; stripped: unknown[] } | undefined

	for (const [key, originalValue] of Object.entries(schema)) {
		if (isUnsupportedKeyword(key, originalValue)) {
			removed[key] = originalValue
			if (key === "additionalProperties") {
				result[key] = false
			}
			continue
		}

		let value = originalValue
		if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
			value = Object.fromEntries(
				Object.entries(value).map(([name, subSchema]) => [
					name,
					stripNode(subSchema, insideNot, `${path}/${key}/${escapePointerToken(name)}`, facts),
				]),
			)
		} else if (key === "not" && isRecord(value)) {
			const childContext = !insideNot
			const strippedNot = stripNode(value, childContext, `${path}/not`, facts)
			if (insideNot) {
				// Inside a negation context the stripped subtree only
				// widens, which relaxes the enclosing negation - keep it.
				value = strippedNot
			} else {
				// The drop decision is made after the key loop: a predicate
				// that only references schemas can reach a target stripping
				// later in the same loop (review 4726104174). The
				// placeholder keeps the key order stable for the
				// changed-path recording.
				result[key] = originalValue
				pendingNotDrops.push({ key, original: originalValue, stripped: strippedNot })
				continue
			}
		} else if (key === "if" && isRecord(value)) {
			// value is schema.if; reuse the pre-computed strip instead of
			// stripping the predicate a second time. The hint decision is
			// made after the key loop, when the changed-path set is
			// complete (review 4726104174).
			value = compiledIf
			ifOriginal = originalValue
			hasIf = true
		} else if (SCHEMA_LIST_KEYWORDS.has(key) && Array.isArray(value)) {
			const branches: unknown[] = value
			const childPath = `${path}/${key}`
			const stripped = branches.map((branch, index) =>
				stripNode(branch, insideNot, `${childPath}/${index}`, facts),
			)
			const branchesStripped = stripped.some((branch, index) => !deepEqualJson(branch, branches[index]))
			if (key === "oneOf" && !insideNot) {
				if (branchesStripped) {
					// oneOf accepts exactly one alternative: stripping the
					// distinguishing constraints makes every value match
					// several branches and oneOf would accept nothing. The
					// branches relax under the overlap-safe anyOf position
					// instead; each branch keeps its removed constraints as
					// the description hint (issue #547 review 4716476955).
					// The relocation is recorded once the install below
					// knows the new position.
					relaxedOneOf = stripped
					oneOfRelocated.push({ path })
					continue
				}
				// The branch objects are unchanged, but a branch that only
				// references schemas applies its targets at validation
				// time: whether a reached target changed is decided after
				// the key loop, when the changed-path set is complete
				// (review 4726104174).
				pendingOneOf = { original: branches, stripped }
				result[key] = value
				continue
			}
			value = stripped
		} else if (SCHEMA_VALUE_KEYWORDS.has(key)) {
			// Only `not` is a negative context: its subtree keeps a changed oneOf
			// in place, and a nested `not` flips the parity back (issue #547
			// review 4719419437).
			const childContext = insideNot
			value = Array.isArray(value)
				? value.map((entry, index) => stripNode(entry, childContext, `${path}/${key}/${index}`, facts))
				: stripNode(value, childContext, `${path}/${key}`, facts)
		}
		if (key === "then" || key === "else") {
			// A branch of a conditional: whether it drops is decided
			// after the key loop, from the complete changed-path set
			// (reviews 4725679729, 4726104174).
			conditionalBranches.push({ key, original: originalValue })
		}
		result[key] = value
	}

	// The changed-path set is complete: make the reference-aware retention
	// decisions now (review 4726104174).
	const conditionalStripped =
		compiledIf !== undefined &&
		(!deepEqualJson(compiledIf, schema.if) || (deciding && subtreeReachesChangedTarget(schema.if, facts)))
	if (hasIf && conditionalStripped && !insideNot) {
		// The original predicate travels into the hint beside its dropped
		// branches (review 4725679729); the bare stripped predicate stays
		// below - it asserts nothing.
		removed.if = ifOriginal
	}
	let conditionalEvaluationLost = false
	let conditionalItemEvaluationLost = false
	for (const branch of conditionalBranches) {
		if (conditionalStripped && !insideNot) {
			// The stripped predicate selects the other branch for values
			// the original rejected: a retained branch would reject values
			// the original schema accepted (review 4725679729). The branch
			// travels into the hint beside the original predicate; the
			// bare predicate stays in place, because a bare if applies no
			// assertion. Inside a negation context the stripped branches
			// only widen the negated subtree, which relaxes the enclosing
			// negation - keep them.
			// A dropped branch that evaluated keys (its properties or
			// patternProperties rules) takes those evaluations with it: a
			// retained unevaluatedProperties rule at this level would then
			// forbid a value the original accepted, so it relaxes below
			// (review 4726391005).
			conditionalEvaluationLost = conditionalEvaluationLost || carriesPropertyEvaluation(branch.original)
			conditionalItemEvaluationLost = conditionalItemEvaluationLost || carriesItemEvaluation(branch.original)
			delete result[branch.key]
			removed[branch.key] = branch.original
		}
	}
	if (conditionalEvaluationLost) {
		if (result.unevaluatedProperties === false) {
			result.unevaluatedProperties = true
		} else if (isRecord(result.unevaluatedProperties)) {
			result.unevaluatedProperties = true
		}
	}
	// The same dependency for array closures: a dropped branch that
	// evaluated items (its items, prefixItems, additionalItems or
	// contains rules) strands a retained unevaluatedItems rule. A
	// retained items evaluates every remaining index, so the restriction
	// stays only beside one (review 4728045848).
	if (conditionalItemEvaluationLost && !("items" in result)) {
		if (result.unevaluatedItems === false) {
			result.unevaluatedItems = true
		} else if (isRecord(result.unevaluatedItems)) {
			result.unevaluatedItems = true
		}
	}
	// The loss travels up through same-instance applicators: a
	// conditional embedded through allOf applies at THIS location too,
	// so evaluation it lost inside its dropped branches strands a
	// retained closure here as well - the relaxations above only reach
	// the conditional's own node (review 4728045852). The decision runs
	// in the deciding pass, when the loss record is complete (the same
	// rule the other reference-aware decisions follow).
	if (deciding) {
		const here = decodePathSegments(path)
		let allOfPropertyLoss = false
		let allOfItemLoss = false
		for (const lost of facts.lostEvaluations) {
			if (!reachesThroughAllOfHops(here, lost.path)) {
				continue
			}
			if (lost.kind === "properties") {
				allOfPropertyLoss = true
			} else {
				allOfItemLoss = true
			}
		}
		if (allOfPropertyLoss) {
			if (result.unevaluatedProperties === false) {
				result.unevaluatedProperties = true
			} else if (isRecord(result.unevaluatedProperties)) {
				result.unevaluatedProperties = true
			}
		}
		if (allOfItemLoss && !("items" in result)) {
			if (result.unevaluatedItems === false) {
				result.unevaluatedItems = true
			} else if (isRecord(result.unevaluatedItems)) {
				result.unevaluatedItems = true
			}
		}
	}
	// Record where the loss happened: an enclosing node consults these
	// paths through the same-instance hop check above. Each pass
	// records its own drops, so the deciding pass sees exactly the
	// drops it made.
	if (conditionalStripped && !insideNot) {
		if (conditionalEvaluationLost) {
			facts.lostEvaluations.push({ path: decodePathSegments(path), kind: "properties" })
		}
		if (conditionalItemEvaluationLost) {
			facts.lostEvaluations.push({ path: decodePathSegments(path), kind: "items" })
		}
	}
	for (const pending of pendingNotDrops) {
		const directChanged = !deepEqualJson(pending.stripped, pending.original)
		if (directChanged || (deciding && subtreeReachesChangedTarget(pending.original, facts))) {
			// The negated subtree lost a keyword, or the negation only
			// references a target that changed: the stripped or
			// re-referenced predicate can match values the original did
			// not, and the retained negation would reject a value the
			// original accepted (reviews 4725679664, 4726104174). Dropping
			// the negation is the strictly relaxing direction; the whole
			// original subtree stays visible as the hint.
			delete result[pending.key]
			removed[pending.key] = pending.original
		} else {
			result[pending.key] = pending.stripped
		}
	}
	if (pendingOneOf && deciding && subtreeReachesChangedTarget(pendingOneOf.original, facts)) {
		// Every value now matches several branches through the changed
		// target and oneOf would accept nothing: the branches relax under
		// the overlap-safe anyOf position (review 4726104174).
		relaxedOneOf = pendingOneOf.stripped
		oneOfRelocated.push({ path })
		delete result.oneOf
	}

	if (relaxedOneOf) {
		// Sibling constraints apply together, never as alternatives: an
		// unchanged anyOf or allOf sibling stays where it is and the relaxed
		// branches become one separate allOf conjunct; with no sibling the
		// branches keep the anyOf position unchanged.
		const alternatives = { anyOf: relaxedOneOf }
		if (Array.isArray(result.anyOf) || Array.isArray(result.allOf)) {
			const existing = Array.isArray(result.allOf) ? (result.allOf as unknown[]) : []
			result.allOf = [...existing, alternatives]
			// The branches now live one level deeper than the old oneOf
			// position: every pointer that named `<path>/oneOf` is
			// rewritten to the conjunct's anyOf (review 4725679725).
			const conjunctIndex = existing.length
			for (const relocation of oneOfRelocated) {
				facts.relocations.push({
					oldPrefix: `${relocation.path}/oneOf`,
					newPrefix: `${relocation.path}/allOf/${conjunctIndex}/anyOf`,
				})
			}
		} else {
			result.anyOf = relaxedOneOf
			for (const relocation of oneOfRelocated) {
				facts.relocations.push({
					oldPrefix: `${relocation.path}/oneOf`,
					newPrefix: `${relocation.path}/anyOf`,
				})
			}
		}
	}

	if (Object.keys(removed).length > 0) {
		const constraintNote = `Constraints: ${JSON.stringify(removed)}`
		result.description =
			typeof result.description === "string" && result.description.length > 0
				? `${result.description}\n\n${constraintNote}`
				: constraintNote
	}

	// A node whose stripped form differs from its input marks a change a
	// "$ref" elsewhere can reach: the changed path feeds the
	// ref-aware retention decisions above (review 4726104174).
	if (!deepEqualJson(result, schema)) {
		facts.changedPaths.push(decodePathSegments(path))
	}

	return result
}
