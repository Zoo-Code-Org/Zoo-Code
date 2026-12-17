---- MODULE McpTemplateParameters ----
(* PR #2487: parameters and method indexes enter SimpleInstaller.installMcp.
   Expect literal values, unchanged keys, and selection before substitution. *)
(* First invariants preceded review. Two model findings added computed output
   and an independent check of method precedence and fallback. *)
(* Symbolic decision table, not a JSON parser or a proof of the code.
   Tests replay payload and key classes, not all 16 index pairs. *)
(* Ratchet: one covered, three added; gaps are invalid-template I/O,
   special object keys, and nested formats. Tests cover the first two gaps. *)
(* Cost: about 30 minutes of model work. Eight TLC configs are run by hand.
   Expected result: 256 states pass; seven fault configs fail. *)
(* No new production defect found. Test additions cover the review gaps. *)
EXTENDS Integers
CONSTANTS ParseFirst, SinglePass, LiteralReplacement, PreserveKeys, SelectFirst, LiteralKeys, OverrideWins
VARIABLE input
Indexes == {-1, 0, 1, 99}
Init == input \in [payload : {"plain", "syntax", "replacement", "placeholder"},
                  selected : Indexes, override : Indexes,
                  key : {"plain", "regexMeta"}, templateKey : BOOLEAN]
Next == UNCHANGED input
Valid(i) == i \in {0, 1}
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
    IF input.override \in {0, 1} THEN input.override
    ELSE IF input.selected \in {0, 1} THEN input.selected ELSE 0
Spec == Init /\ [][Next]_input
====
