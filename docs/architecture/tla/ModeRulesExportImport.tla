---- MODULE ModeRulesExportImport ----
\* Source: project rules path and export/import action in CustomModesManager.
\* Sink: export YAML and importRulesFiles recursive removal.
\* Failure: outside rules are omitted from export, then import removes them.
\* Invariants: outside rules cannot export successfully or be removed.
\* Expect: the original behavior fails both checks; guarded behavior passes.
\* Review ratchet: #2994 Claude and CodeRabbit findings, 0 covered, 3 added, 0 gaps.
\* Later Claude review 17f7e14b: 2 containment guards covered, 3 input/test gaps.
\* Real-code tests now cover ENOENT/EACCES/ELOOP, strict descendants,
\* a real outside link, and valid/invalid .roomodes fallback entries.
\* CodeRabbit persistence check: a rule or resolved folder that vanishes must fail.
\* Claude test gaps: project source and cross-drive paths map to inside/outside.
\* CodeRabbit later outside-file replacement maps to outside; export must fail.
\* A dangling .roo link maps to outside; import must refuse before writes.
\* Cost: one small model and focused export/import tests.
\* Result: base 10 states pass; NoExportGuard 6, NoImportGuard 9,
\* and NoIncompleteExport 8 fail. TLC 2.19 ran directly; check.sh uses a newer flag.
\* Real-code replay: focused manager and webview response tests pass.

CONSTANT FailOutsideExport, GuardOutsideImport, FailIncompleteExport
VARIABLES location, action, exported, removed
vars == <<location, action, exported, removed>>

Init ==
    /\ location \in {"inside", "outside", "missing", "vanished"}
    /\ action = "start"
    /\ exported = FALSE
    /\ removed = FALSE

Export ==
    /\ action = "start"
    /\ action' = "exported"
    /\ exported' = ~(location = "outside" /\ FailOutsideExport)
                   /\ ~(location = "vanished" /\ FailIncompleteExport)
    /\ UNCHANGED <<location, removed>>

Import ==
    /\ action = "exported"
    /\ action' = "imported"
    /\ removed' = (location = "outside" /\ ~GuardOutsideImport)
    /\ UNCHANGED <<location, exported>>

Next == Export \/ Import
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ location \in {"inside", "outside", "missing", "vanished"}
    /\ action \in {"start", "exported", "imported"}
    /\ exported \in BOOLEAN
    /\ removed \in BOOLEAN

NoSilentOutsideExport == (location = "outside" => ~exported)
NoIncompleteExport == (location = "vanished" => ~exported)
NoOutsideRemoval == (location = "outside" => ~removed)
====
