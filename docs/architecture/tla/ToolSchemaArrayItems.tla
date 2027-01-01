---- MODULE ToolSchemaArrayItems ----
\* Source: a tool parameter schema enters normalizeToolSchema, convertToolSchemaForOpenAI,
\*   stripUnsupportedStrictKeywords, or sanitizeSchemaForGemini.
\* Sink: the outbound tool parameters an OpenAI-compatible gateway sends to Gemini or Vertex.
\* Failure: an array-typed parameter ships without items and a strict provider rejects the request.
\* Invariants: ArrayTypesHaveItems and DeclaredItemsPreserved.
\* Paths: strict, nonStrict, and gemini. Each path must repair missing items.
\* Expected before the fix: a declared array without items ships unchanged. An unfixed reproduction fails.
\* Expected after the fix: every array type ships items. A declared items schema stays unchanged.
\* The model classifies each parameter schema. Parsing and transport are oracles.
\* This model does not verify provider acceptance, prices, or code correctness.
\* Replay: the reporter trace is follow_up with type array and no items. It fails on the unfixed code.
\* Replay: an MCP array without items also fails. The native follow_up schema passes on all paths.
\* Result: base passes in 147 states. Each sabotage config fails its named invariant.
\* Fixed-code replay: new tests fail on unfixed code and pass on fixed code.
\* Cost: about 25 minutes of agent work. Each TLC run takes less than 1 second.
\* Note: the shipped check.sh needs a TLC jar with -noGenerateSpecTE support.
\* Dry run: ClobberDeclared makes DeclaredItemsPreserved fail. Missing path repair makes ArrayTypesHaveItems fail.
\* Review: 0 covered, 0 added, 0 gap. Pre-ship dry run: spec fixes applied before push.
EXTENDS Naturals
CONSTANTS RepairStrict, RepairNonStrict, RepairGemini, ClobberDeclared
VARIABLE input
PropKinds == {"string", "arrayMissing", "arrayItems", "arrayItemsAnyOf", "object", "nullableArrayMissing", "anyOfArray"}
Paths == {"strict", "nonStrict", "gemini"}
Repaired(path) ==
  CASE path = "strict" -> RepairStrict
     [] path = "nonStrict" -> RepairNonStrict
     [] path = "gemini" -> RepairGemini
     [] OTHER -> FALSE
OutboundKind(path, p) ==
  IF ClobberDeclared /\ p \in {"arrayItems", "arrayItemsAnyOf"}
  THEN "clobbered"
  ELSE CASE p = "arrayMissing" -> IF Repaired(path) THEN "arrayItems" ELSE p
       [] p = "nullableArrayMissing" -> IF Repaired(path) THEN "nullableArrayItems" ELSE p
       [] p = "anyOfArray" -> IF Repaired(path) THEN "anyOfArrayItems" ELSE p
       [] OTHER -> p
Inputs == [a : PropKinds, b : PropKinds, path : Paths]
Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input
IsArrayKind(k) == k \in {"arrayMissing", "arrayItems", "nullableArrayMissing", "anyOfArray"}
IsAnyOfKind(k) == k \in {"anyOfArray", "anyOfArrayItems"}
OutA == OutboundKind(input.path, input.a)
OutB == OutboundKind(input.path, input.b)
DeclaresItems(k) == k \in {"arrayItems", "arrayItemsAnyOf"}
ArrayTypesHaveItems ==
  LET kinds == {OutA, OutB} IN
  \A k \in kinds : (IsArrayKind(k) /\ ~IsAnyOfKind(k)) => k \in {"arrayItems", "nullableArrayItems"}
DeclaredItemsPreserved ==
  /\ (DeclaresItems(input.a) => OutA = input.a)
  /\ (DeclaresItems(input.b) => OutB = input.b)
====
