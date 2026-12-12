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
\* Simplification expectation: derive notices from the selected input, writer, phase, and guard constants.
\* Before completion notices is zero; Apply deterministically assigns the expression below.
\* Expect 61 states and the same six failed variants. Result: both expectations hold.
\* State dumps match after dropping notices. Cost: remove one variable; 27 native input tests pass.
\* No independent defect found. The model does not prove the code.
\* Simplification: Select and Apply run once in a fixed order, so each invariant is a check over the input domain.
\* Constant ASSUMEs replace the two steps. Expect: fixed passes with no states. Each of six variants fails.
\* Result: fixed passes with no states, down from 61. Each of six variants fails its named ASSUME.
CONSTANTS ReportOnce
CONSTANTS AcceptNull, ReportError, ValidateInput, SkipMissing, PreserveExtra
Inputs == {"valid", "nullServers", "invalid", "ioError", "absent"}
Writers == {"install", "update", "remove"}
Bad(input) == input = "ioError" \/ (input = "invalid" /\ ValidateInput)
EmptyDenied(input, writer) == input = "nullServers" /\ (writer # "install" \/ ~AcceptNull)
NoChange(input, writer) == writer = "remove" /\ input = "absent" /\ SkipMissing
Writes(input, writer) == ~Bad(input) /\ ~EmptyDenied(input, writer) /\ ~NoChange(input, writer)
Accepted(input, writer) == ~Bad(input) /\ ~EmptyDenied(input, writer)
Error(input, writer) == Bad(input) /\ (writer # "remove" \/ ReportError)
\* The manager reports a removal failure. The handler must not report it again.
Notices(input, writer) == IF writer = "remove" /\ Bad(input) THEN IF ReportOnce THEN 1 ELSE 2 ELSE 0
ASSUME OneNotice == \A input \in Inputs, writer \in Writers : Notices(input, writer) <= 1
ASSUME AcceptEmpty == \A input \in {"valid", "nullServers"} : Accepted(input, "install")
ASSUME RejectInvalid == \A writer \in Writers : ~Writes("invalid", writer)
ASSUME ReportFailure == \A input \in {"ioError", "invalid"}, writer \in Writers : Error(input, writer)
ASSUME SkipAbsent == ~Writes("absent", "remove")
ASSUME KeepExtra == \A input \in Inputs, writer \in Writers, extra \in BOOLEAN :
    ~Writes(input, writer) \/ ~extra \/ PreserveExtra
====
