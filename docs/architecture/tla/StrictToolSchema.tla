---- MODULE StrictToolSchema ----
\* Models the strict tool schema path of issue #547 (DeepSeek tool calling).
\* Source: a tool schema declared by the repo - an MCP server schema is
\* NOT modeled: convertToolsForOpenAI disables strict mode for MCP tools
\* and bypasses both transforms (4732167523). Properties
\* are required or optional, a property can hold a forbidden keyword, a type
\* can already hold "null", and a property can hold an enum. The model uses
\* one property q; the forced rule "required = every key" is true by
\* construction. Sink: the emitted strict schema. A strict endpoint accepts
\* it only when optional keys are nullable and no forbidden keyword
\* survives. The invariants state that contract.
\* Functions: BaseProvider.convertToolSchemaForOpenAI and
\* stripUnsupportedStrictKeywords (src/api/transform/strict-tool-schema.ts),
\* called by convertToolsForOpenAI (src/api/providers/base-provider.ts) with
\* strict true - the base strict path the other OpenAI-compatible providers
\* run by default; the DeepSeek handler calls it with strict false and
\* compiles the parameters with the DeepSeek dialect (review 4729339421).
\* Failures, each stated by its invariant:
\* 1. "null" is stripped and never added, so an optional property becomes a
\*    required value property. Invariant: OptionalNullable.
\* 2. "pattern" survives the strip pass (HTTP 422). Invariant:
\*    NoForbiddenKeyword. 3. a required property keeps "null". Invariant:
\*    RequiredNotNull.
\* 4. an optional enum gains "null" in its type list only. Invariant:
\*    OptionalNullable through the oracle AcceptsNull.
\* First version: written before the fix, from the issue text alone.
\* Expected: Fixed holds; every sabotage cfg in StrictToolSchemaMC.tla
\* fails exactly the invariant its override names. Replay: the unit tests
\* in base-provider.spec.ts and strict-tool-schema.spec.ts run the real
\* conversion on mocked schemas. Not modeled: message serialization, XML
\* output (removed by design), tool result order (serial execution).
\* Cost: each config checks in seconds.
\* Findings ratchet, by review round (review id; added invariants or
\* inputs). Invariants: OptionalNullable, RequiredNotNull,
\* NoForbiddenKeyword, NestedOrMultiStillNullable, WrappedInnerStrict,
\* OneOfValuesKept, NotOneOfValueKept, CondValuesKept.
\* R1: 1 added (4658277638; the other 3 round-1 findings were code fixes
\*   replayed by unit tests).
\* R2: 2 added (4674816413, 4674816421); 4674816417 is an execution-layer
\*   contract (BaseTool.null-sentinels.spec.ts). R3: 1 added (4675120035).
\* R6: 1 added (4675584064). R7: 0, 2 gap (4680624688, mutation
\*   7079812310). R8: 1 added (4716476955); 6084531532 covered.
\* R9: 1 added (4719419437); 4719419445, 4719419450 outside. R10: 1 added
\*   (via-map conjunct). R13: 2 added (4725679664 NotOneOfValueKept,
\*   4725679729 CondValuesKept). R14: 1 added (4726104174 notRefPat,
\*   condRefPat, oneOfRefPat).
\* R15: 2 added (4726390981 shape flags admit a reference-only change;
\*   4726390986 a nested wrapper can be an allOf conjunct); 10 gap pinned
\*   by unit tests (4726391005 unevaluated* interplay, 4726391009
\*   percent-encoded pointers, 4726391002 own-key walks, 4726390984
\*   sort-once, 4726390978 header length, oracle tightenings 4726390991,
\*   4726390993, 4726390997, 4726390983).
\* R16: 0 added, 4 gap (4728045833 own-key wrap walk, 4728045843 nested
\*   relocation composition, 4728045848 and 4728045852 unevaluated*
\*   interplay - all unit regressions).
\* R17 (CodeRabbit on 2de20769d): 0 added, 14 gap, all unit regressions:
\*   pointer-map family (4729339481/86/90/94, 4729339443/48), unevaluated*
\*   family (4728409058, 4729339483), wrap route (4729339446), execution
\*   layer (4729342947), oracle strengthenings (4729339450/53/59/63/34).
\* R18 (CodeRabbit on bc4e7e63a): 0 added, 9 gap, all unit regressions
\*   and header input-scope edits (wrap evaluator 4732167527/33/35,
\*   oracle 4732167541/48, pointers 4732167554/57/64, header
\*   4732167523).
\*   Hygiene: sabotage replacements to StrictToolSchemaMC.tla
\*   (4729339427), DeepSeek header path (4729339421), module <300 lines
\*   (4729339430).
\* R19 (CodeRabbit on 8dff9a415): 1 added (4732432594 a negated const
\*   pin evaluates exactly, so the negation keeps null accepted);
\*   4732432596 gap pinned by unit tests (the root resource's declared
\*   path serializes as "#", pointer serialization below the model).

EXTENDS Naturals, TLC

\* The name of the one modelled property.
q == "q"

VARIABLES declaredReq, qNullable, declaredPat, qEnum, nestedWrapper, nestedMatches, oneOfMultiNull, NestedIsOneOf, wrappedInner, patOneOf, notOneOf, notOneOfViaMap, notBranchPat, notBranchPatViaMap, condPat, notRefPat, condRefPat, oneOfRefPat, condShape, oneOfShape, notConstPin

Props == {q}
Types == {"str", "null"}
\* The declared enum values of q when the property is enum-constrained.
EnumVals == {"a", "b"}

\* The code under test: each hook's SABOTAGE replacement lives in
\* StrictToolSchemaMC.tla (review 4729339427); these are the fixed hooks.
\* Fixed: an optional property gains "null"; a declared null is kept.
OptionalAsNullable(optional) == optional
\* Fixed: an optional enum property gains "null" in its enum too.
EnumAsNullable(optional) == optional
\* Fixed: the strip pass removes the pattern keyword.
EmittedKeepsPattern(declared) == FALSE
\* Fixed: a nested wrapper is looked through - it accepts null exactly
\* when its own combinator does: anyOf needs at least one accepting
\* alternative, oneOf exactly one (4675120035), an allOf wrapper
\* (NestedIsOneOf = 2) every conjunct (4726390986).
RecursesIntoNested(nm) ==
    IF NestedIsOneOf = 2 THEN nm = 2
    ELSE IF nm = 1 THEN TRUE
    ELSE IF nm >= 2 THEN NestedIsOneOf = 0
    ELSE FALSE
\* Fixed: an optional oneOf with MULTIPLE null-accepting alternatives is
\* wrapped in an outer anyOf with a null alternative, so null matches
\* exactly one outer alternative (review 4674816421).
WrapsMultiMatch(multi) == multi => TRUE
\* Fixed: when a multi-match wrap hides the original's effective type, the
\* original's own inner schema is normalized BEFORE the wrap - required =
\* every key and additionalProperties: false on the object original
\* (4675158952), on the array original's items object (4675584064), with or
\* without declared properties (6084531532).
NormalizesWrappedInner(shape) == shape # "none"
\* Fixed: a oneOf whose pattern-distinguished alternatives were stripped
\* (every value now matches both) relaxes under anyOf, so a value matching
\* exactly one original alternative stays accepted (review 4716476955).
RelaxesChangedOneOf(oneOf) == oneOf
\* Fixed: a `not` whose subtree lost a keyword is dropped outside a
\* negation context - a retained negation over stripped branches would
\* reject a value the original accepted (review 4725679664; the fact also
\* covers a $ref-reached target change, 4726104174).
DropsChangedNot(changed) == changed
\* Fixed: the same negation decision when the oneOf sits behind a
\* schema-map keyword (round 10 context).
DropsChangedNotViaMap(changed) == changed
\* Fixed: a conditional whose if predicate lost a keyword keeps the bare
\* stripped predicate (it asserts nothing) and drops its then/else
\* branches, so the values both original branches accepted stay accepted
\* (review 4725679729).
DropsChangedConditional(changed) == changed

\* Fixed (4732432594): a const pin accepts null exactly when it pins
\* null. The modeled pin is "str" (a pin ON null admits the value
\* anyway), so the fixed verdict is rejection and the negation of the
\* pin accepts null - the caller leaves the one-alternative oneOf
\* untouched. A pin mis-reported as null-accepting makes the negation
\* report rejection, the caller append an explicit null alternative,
\* and null match BOTH oneOf alternatives: exactly-one rejects it.
ConstVerdictAcceptsNull(pinIncludesNull) == pinIncludesNull
NotConstPinNullable == ~ConstVerdictAcceptsNull(FALSE)

DeclaredType == {"str"} \cup (IF qNullable THEN {"null"} ELSE {})

\* TRUE when the property is constrained to an enum. The unconstrained
\* optional string is the passing control for the acceptance oracle.
DeclaredEnum == IF qEnum THEN EnumVals ELSE {}

\* The type the conversion emits for q. Optional: the union with "null".
\* Required: the declared null is removed.
EmittedType ==
    LET base == DeclaredType
    IN IF OptionalAsNullable(q \notin declaredReq)
       THEN base \cup {"null"}
       ELSE base \ {"null"}

\* The enum the conversion emits for q.
EmittedEnum ==
    IF ~qEnum THEN {}
    ELSE IF (q \notin declaredReq) /\ EnumAsNullable(q \notin declaredReq)
         THEN DeclaredEnum \cup {"null"}
         ELSE DeclaredEnum

\* The pattern keyword state of the emitted property.
EmittedPattern == EmittedKeepsPattern(declaredPat)

\* Simplified Draft 2020-12 validator for q and null: type membership AND
\* enum membership (a type-only oracle misses the enum half, so LegacyEnum
\* fails only here). The TRUE acceptance of the emitted schema, not the
\* evaluator's report: a nested wrapper accepts null when its nested
\* combinator truly does OR the report appended an outer null alternative;
\* a multi-match oneOf accepts null exactly when it was wrapped.
NestedCombinatorTruth ==
    IF NestedIsOneOf = 1 THEN nestedMatches = 1
    ELSE IF NestedIsOneOf = 2 THEN nestedMatches = 2
    ELSE nestedMatches >= 1
CombinatorGroundTruth ==
    IF nestedWrapper THEN NestedCombinatorTruth \/ ~RecursesIntoNested(nestedMatches)
    ELSE IF oneOfMultiNull THEN WrapsMultiMatch(oneOfMultiNull)
    ELSE TRUE

AcceptsNull ==
    /\ "null" \in EmittedType
    /\ (qEnum => "null" \in EmittedEnum)
    /\ ((nestedWrapper \/ oneOfMultiNull) => CombinatorGroundTruth)
    /\ (notConstPin => NotConstPinNullable)

\* The strict constraints the emitted wrapped original's inner schema
\* carries. Object shape: the original itself. Array shape: its items
\* object. None: no inner schema to normalize.
EmittedInnerStrict == NormalizesWrappedInner(wrappedInner)

\* A nested wrapper and a multi-match oneOf are two shapes of the same
\* property; the code normalizes at most one combinator route per property.
Init ==
    /\ declaredReq \in {Props, {}}
    /\ qNullable \in BOOLEAN
    /\ declaredPat \in BOOLEAN
    /\ qEnum \in BOOLEAN
    /\ nestedWrapper \in BOOLEAN
    /\ nestedMatches \in 0..2
    /\ oneOfMultiNull \in BOOLEAN
    /\ NestedIsOneOf \in {0, 1, 2}
    /\ wrappedInner \in {"none", "object", "array"}
    /\ patOneOf \in BOOLEAN
    /\ notOneOf \in BOOLEAN
    /\ notOneOfViaMap \in BOOLEAN
    /\ notBranchPat \in BOOLEAN
    /\ notBranchPatViaMap \in BOOLEAN
    /\ condPat \in BOOLEAN
    /\ notRefPat \in BOOLEAN
    /\ condRefPat \in BOOLEAN
    /\ oneOfRefPat \in BOOLEAN
    /\ condShape \in BOOLEAN
    /\ oneOfShape \in BOOLEAN
    /\ notConstPin \in BOOLEAN
    /\ (notBranchPat => notOneOf)
    /\ (notBranchPatViaMap => notOneOfViaMap)
    /\ (notRefPat => notOneOf)
    /\ (condPat => condShape)
    /\ (condRefPat => condShape)
    /\ (patOneOf => oneOfShape)
    /\ (oneOfRefPat => oneOfShape)
    /\ ~(nestedWrapper /\ oneOfMultiNull)
    /\ (notConstPin => ~(nestedWrapper \/ oneOfMultiNull))
    /\ (wrappedInner # "none" => oneOfMultiNull)

\* The state predicate reuses Init's constraints - every variable
\* constraint lives in exactly one place (module 300-line cap).
TypeOK == Init

Next == UNCHANGED <<declaredReq, qNullable, declaredPat, qEnum, nestedWrapper, nestedMatches, oneOfMultiNull, NestedIsOneOf, wrappedInner, patOneOf, notOneOf, notOneOfViaMap, notBranchPat, notBranchPatViaMap, condPat, notRefPat, condRefPat, oneOfRefPat, condShape, oneOfShape, notConstPin>>

Spec == Init /\ [][Next]_<<declaredReq, qNullable, declaredPat, qEnum, nestedWrapper, nestedMatches, oneOfMultiNull, NestedIsOneOf, wrappedInner, patOneOf, notOneOf, notOneOfViaMap, notBranchPat, notBranchPatViaMap, condPat, notRefPat, condRefPat, oneOfRefPat, condShape, oneOfShape, notConstPin>>

\* An optional property stays optional: the emitted schema accepts null.
\* The oracle checks the whole schema, not only the type list.
OptionalNullable == (q \notin declaredReq) => AcceptsNull

\* A required property stays a value property.
RequiredNotNull == (q \in declaredReq) => "null" \notin EmittedType

\* No forbidden keyword reaches the endpoint.
NoForbiddenKeyword == EmittedPattern = FALSE

\* A nested wrapper is looked through (4674816413) and a multi-null-match
\* oneOf is wrapped (4674816421); null stays accepted.
NestedOrMultiStillNullable == ((q \notin declaredReq) /\ (nestedWrapper \/ oneOfMultiNull)) => AcceptsNull

\* A wrapped original's inner schema keeps the strict constraints
\* (4675158952 object shape, 4675584064 array items shape); the stripping
\* pass must not lose them.
WrappedInnerStrict == (oneOfMultiNull /\ wrappedInner # "none") => EmittedInnerStrict

\* A oneOf whose distinguishing alternatives were stripped must relax
\* under anyOf: "a" (matching exactly one ^a$/^b$ alternative) stays
\* accepted whether the change sits in the branch or in a $ref target
\* (4726104174); the flags presuppose the oneOf shape, not each other
\* (4726390981). Under the sabotage the stripped rule accepts nothing.
OneOfAcceptsMatchingValue(changed) ==
    IF RelaxesChangedOneOf(changed) THEN TRUE
    ELSE ~changed
OneOfValuesKept == oneOfShape => OneOfAcceptsMatchingValue(patOneOf \/ oneOfRefPat)

\* The negation acceptance check REPLACES the round-9/10 position hooks
\* (TRUE regardless of strip facts). b matches ZERO declared branches;
\* after stripping, the pattern-less branch matches b by type alone, the
\* retained exactly-one rule sees one match, and the negation rejects b -
\* the pattern change counts in the branch or in a $ref target (notRefPat,
\* 4726104174). b stays accepted exactly when the negation dropped or no
\* branch lost a pattern; the unchanged negation is the passing control,
\* and the via-map conjunct models the schema-map keyword shape (round 10).
NotOneOfAcceptsB(changed) ==
    IF DropsChangedNot(changed) THEN TRUE
    ELSE ~changed
NotOneOfAcceptsBViaMap(changed) ==
    IF DropsChangedNotViaMap(changed) THEN TRUE
    ELSE ~changed
NotOneOfValueKept ==
    /\ (notOneOf => NotOneOfAcceptsB(notBranchPat \/ notRefPat))
    /\ (notOneOfViaMap => NotOneOfAcceptsBViaMap(notBranchPatViaMap))

\* The ELSE-branch value (4725679729): the stripped predicate selects then
\* for values the original routed to else and the retained then rejects
\* the enum - the else value stays accepted only when the branches dropped
\* or the predicate kept its keyword, directly or through a $ref target
\* (condRefPat, 4726104174); the then value follows the same derivation.
CondAcceptsElseValue(changed) ==
    IF DropsChangedConditional(changed) THEN TRUE
    ELSE ~changed
CondValuesKept == condShape => CondAcceptsElseValue(condPat \/ condRefPat)

====
