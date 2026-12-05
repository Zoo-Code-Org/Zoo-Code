---- MODULE McpSettingsInputs ----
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
CONSTANTS AcceptNull, ReportError, ValidateInput, SkipMissing, PreserveExtra
VARIABLES phase, input, writer, extra, written, error, accepted, kept
vars == <<phase, input, writer, extra, written, error, accepted, kept>>
Init == phase = "select" /\ input = "valid" /\ writer = "install" /\ extra = FALSE
    /\ written = FALSE /\ error = FALSE /\ accepted = FALSE /\ kept = TRUE
Select ==
    /\ phase = "select" /\ phase' = "apply"
    /\ input' \in {"valid", "nullServers", "invalid", "ioError", "absent"}
    /\ writer' \in {"install", "update", "remove"} /\ extra' \in BOOLEAN
    /\ UNCHANGED <<written, error, accepted, kept>>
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
AcceptEmpty == phase = "done" /\ writer = "install" /\ input \in {"valid", "nullServers"} => accepted
ReportFailure == phase = "done" /\ input \in {"ioError", "invalid"} => error
RejectInvalid == phase = "done" /\ input = "invalid" => ~written
SkipAbsent == phase = "done" /\ writer = "remove" /\ input = "absent" => ~written
KeepExtra == kept
====
