---- MODULE McpSettingsInputs ----
EXTENDS Naturals
\* Review #2762: added #15, #16, #20, #22, #23. The review came before this model.
\* Source: installMcp, removeMcp, and Hub settings writers read a file under the write lock.
\* Sink: safeWriteJson and the caller result. The parser and file errors are oracles.
\* Failure: installation rejects an empty server map, or removal hides a file error.
\* Failure: an invalid file changes, an absent server causes a write, or extra keys disappear.
\* Invariants: AcceptEmpty, ReportFailure, RejectInvalid, SkipAbsent, KeepExtra.
\* Expect: each removed guard fails its invariant. No independent finding is expected.
\* Property tests: SimpleInstaller.spec.ts and mcp-server-toggle.integration.spec.ts.
\* Gap: the test runner and assertion strength require mutation tests, not this input model.
\* Result: fixed and all five variants were checked. The fixed model passes and each variant fails.
\* Replay: null install, removal errors, and absent-server writes fail on old code and pass on the fix.
\* Missing and malformed writer cases preserve the file and row. Unknown keys and allow lists survive.
\* Review: added 5, covered 0, gap 1 for test strength. No independent defect was found.
\* Cost: one agent, shared with the settings review. This model does not prove the code.
\* Review #2762 through 293de2b9d6 #8: covered 1 by KeepExtra; native delete assertion now checks it.
\* Finding #16: added 1. Source: manager reports removal failure; sink: handler returns the failed result.
\* Expect: the handler must not show the manager's error again. Other diagnostics use native assertions.
\* Result: fixed passes in 61 states; all six failure variants fail. Cost: notice count adds no fixed states.
CONSTANTS ReportOnce
CONSTANTS AcceptNull, ReportError, ValidateInput, SkipMissing, PreserveExtra
VARIABLES phase, input, writer, extra, written, error, accepted, kept
vars == << phase, input, writer, extra, written, error, accepted, kept>>
\* Simplification expectation: derive notices from the selected input, writer, phase, and guard constants.
\* Before completion notices is zero; Apply deterministically assigns the expression below.
\* Expect 61 states and the same six failed variants. Result: both expectations hold.
\* State dumps match after dropping notices. Cost: remove one variable; 27 native input tests pass.
\* No independent defect found. The model does not prove the code.
notices == IF phase = "done" /\ writer = "remove"
              /\ (input = "ioError" \/ (input = "invalid" /\ ValidateInput))
           THEN IF ReportOnce THEN 1 ELSE 2
           ELSE 0
Init == phase = "select" /\ input = "valid" /\ writer = "install" /\ extra = FALSE
    /\ written = FALSE /\ error = FALSE /\ accepted = FALSE /\ kept = TRUE
Select ==
    /\ phase = "select" /\ phase' = "apply"
    /\ input' \in {"valid", "nullServers", "invalid", "ioError", "absent"}
    /\ writer' \in {"install", "update", "remove"} /\ extra' \in BOOLEAN
    /\ UNCHANGED << written, error, accepted, kept>>
Apply ==
    /\ phase = "apply" /\ phase' = "done"
    /\ LET invalid == input = "invalid"
           bad == input = "ioError" \/ (invalid /\ ValidateInput)
           emptyDenied == input = "nullServers" /\ (writer # "install" \/ ~AcceptNull)
           noChange == writer = "remove" /\ input = "absent" /\ SkipMissing
           writes == ~bad /\ ~emptyDenied /\ ~noChange
       IN /\ written' = writes
          /\ error' = (bad /\ (writer # "remove" \/ ReportError))
          /\ accepted' = (~bad /\ ~emptyDenied)
          /\ kept' = (~writes \/ ~extra \/ PreserveExtra)
    /\ UNCHANGED <<input, writer, extra>>
Next == Select \/ Apply
Spec == Init /\ [][Next]_vars
OneNotice == notices <= 1
AcceptEmpty == phase = "done" /\ writer = "install" /\ input \in {"valid", "nullServers"} => accepted
ReportFailure == phase = "done" /\ input \in {"ioError", "invalid"} => error
RejectInvalid == phase = "done" /\ input = "invalid" => ~written
SkipAbsent == phase = "done" /\ writer = "remove" /\ input = "absent" => ~written
KeepExtra == kept
====
