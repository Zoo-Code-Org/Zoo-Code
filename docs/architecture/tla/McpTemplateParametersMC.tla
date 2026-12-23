---- MODULE McpTemplateParametersMC ----
(* Bounded input classes for the marketplace parameter model. *)
EXTENDS McpTemplateParameters
BoundedMethods == {0, 1}
Indexes == {-1, 0, 1, 99}
BoundedInputs == [payload : {"plain", "syntax", "replacement", "placeholder"},
                  selected : Indexes, override : Indexes,
                  key : {"plain", "regexMeta"}, templateKey : BOOLEAN]
====
