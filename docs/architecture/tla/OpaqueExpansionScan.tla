---- MODULE OpaqueExpansionScan ----
\* Source: quoted expansion in parseCommand, including heredoc regions.
\* Sink: requiresExplicitApproval, then command auto-approval.
\* Failure: a quoted executable expansion is called safe.
\* Invariant: quoted executable classes set the opaque flag.
\* Expect: old opener path fails; guarded scan passes.
\* Review ratchet: #2997 Claude review, 0 covered, 3 added, 0 gaps.
\* Cost: one small parser decision model and command tests.
\* Result: base 10 states pass; NoBodyFlag 9,
\* NoComplexParameterFlag 10 and NoOpenerFlag 8 fail.
\* Real-code replay: four added command rows and 444 parser tests pass.

CONSTANT FlagOpener, FlagBody, FlagComplexParameter
VARIABLES form, flagged
vars == <<form, flagged>>

Init ==
    /\ form \in {"plain", "quoted", "opener", "body", "complex-parameter"}
    /\ flagged = "unchecked"

Scan ==
    /\ flagged = "unchecked"
    /\ flagged' =
        IF form = "quoted" \/ (form = "opener" /\ FlagOpener) \/
           (form = "body" /\ FlagBody) \/
           (form = "complex-parameter" /\ FlagComplexParameter)
        THEN "true" ELSE "false"
    /\ UNCHANGED form

Next == Scan
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ form \in {"plain", "quoted", "opener", "body", "complex-parameter"}
    /\ flagged \in {"unchecked", "true", "false"}

ExecutableQuotedFlagged ==
    (flagged # "unchecked" /\ form \in {"quoted", "opener", "body", "complex-parameter"}) => flagged = "true"
====
