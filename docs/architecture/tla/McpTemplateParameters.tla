---- MODULE McpTemplateParameters ----
(* PR #2487: parameters and method indexes enter SimpleInstaller.installMcp.
   Expect literal values, unchanged keys, and selection before substitution. *)
(* First invariants preceded review. Two model findings added computed output
   and an independent check of method precedence and fallback. *)
(* Symbolic decision table, not a JSON parser or a proof of the code.
   Tests replay payload and key classes and all 16 bounded index pairs. *)
(* Ratchet: one covered, three added; gaps are invalid-template I/O,
   special object keys, and nested formats. Tests cover the first two gaps. *)
(* Cost: about 30 minutes of model work. Eight TLC configs are run by hand.
   Observed: 256 states pass; seven fault configs fail.
   MC extraction adds about two minutes; the same input cases are retained. *)
(* No new production defect found. Follow-up: 28 installer tests pass.
   Historical nested-format compatibility was held for catalog retirement.
   Current main no longer has the Notion entry; all 68 remaining templates
   parse and install unchanged before substitution. Nested formats are not interpreted. *)
(* Refresh expectation: no new finding. Select the method once using the same
   precedence and fallback. Keep locked settings writes and defer catalog removal. *)
(* Expected: 256 states and all seven faults unchanged. Real tests cover all
   selection pairs and each remaining catalog method through the public installer. *)
(* Review: multiple substitutions in one string are covered by real tests.
   Model gap: this table does not count placeholder occurrences. *)
(* Refresh result: 256 states pass, seven faults fail, and 88 marketplace tests pass. *)
EXTENDS Integers
CONSTANTS ParseFirst, SinglePass, LiteralReplacement, PreserveKeys, SelectFirst, LiteralKeys, OverrideWins, Inputs, MethodIndices
VARIABLE input
Init == input \in Inputs
Next == UNCHANGED input
Valid(i) == i \in MethodIndices
InitialMethod == IF Valid(input.selected) THEN input.selected ELSE 0
ChosenMethod == IF Valid(input.override) /\ (OverrideWins \/ ~Valid(input.selected))
                THEN input.override ELSE InitialMethod
ProcessedMethod == IF SelectFirst THEN ChosenMethod ELSE InitialMethod

(* Symbolic outcomes distinguish corruption at the parsed-value sink. *)
Value == CASE ~ParseFirst /\ input.payload = "syntax" -> "extraField"
           [] ~SinglePass /\ input.payload = "placeholder" -> "secondValue"
           [] ~LiteralReplacement /\ input.payload = "replacement" -> "matchedText"
           [] OTHER -> input.payload
Output == [method |-> ChosenMethod, value |-> Value,
           structure |-> IF Value = "extraField" THEN "changed" ELSE "original",
           key |-> IF ~PreserveKeys /\ input.templateKey THEN "value" ELSE "templateKey",
           matchedKey |-> IF ~LiteralKeys /\ input.key = "regexMeta"
                         THEN "lookalike" ELSE input.key,
           substitutedMethod |-> ProcessedMethod]
StructureSafe == Output.structure = "original"
ValuesNotReprocessed == input.payload = "placeholder" => Output.value = input.payload
ReplacementTokensLiteral == input.payload = "replacement" => Output.value = input.payload
ParameterKeyMatchedLiterally == Output.matchedKey = input.key
KeysUnchanged == Output.key = "templateKey"
SelectedMethodProcessed == Output.substitutedMethod = Output.method
MethodPrecedence == Output.method =
    IF input.override \in MethodIndices THEN input.override
    ELSE IF input.selected \in MethodIndices THEN input.selected ELSE 0
Spec == Init /\ [][Next]_input
====
