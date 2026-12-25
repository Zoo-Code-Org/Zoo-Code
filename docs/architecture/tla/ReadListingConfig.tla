------------------------- MODULE ReadListingConfig -------------------------
\* Source: ListFilesTool and background callers enter listFiles.
\* Sink: ripgrep receives --no-config and returns file names.
\* Failure: one caller's config policy changes the other caller's result.
\* Invariant: background scans honor inherited exclusions; tool scans do not.
\* Expected: scoped flag passes; both universal flag faults fail.
\* Cost: safe 8 states, disable-all fault 8, inherit-all fault 6.
\* Findings: #3052 CodeRabbit, 0 covered, 1 added, 0 gaps.
\* Ripgrep's config interpretation and file matching are oracles.

CONSTANTS DisableForTool, DisableForBackground
VARIABLES caller, configExcludes, phase, configDisabled, nameVisible

vars == <<caller, configExcludes, phase, configDisabled, nameVisible>>

Init == /\ caller \in {"tool", "background"}
        /\ configExcludes \in BOOLEAN
        /\ phase = "start"
        /\ configDisabled = FALSE
        /\ nameVisible = FALSE

Scan == /\ phase = "start"
        /\ configDisabled' = IF caller = "tool" THEN DisableForTool ELSE DisableForBackground
        /\ nameVisible' = (~configExcludes \/ (IF caller = "tool" THEN DisableForTool ELSE DisableForBackground))
        /\ phase' = "done"
        /\ UNCHANGED <<caller, configExcludes>>

Next == Scan
Spec == Init /\ [][Next]_vars

TypeOK == /\ caller \in {"tool", "background"}
          /\ configExcludes \in BOOLEAN
          /\ phase \in {"start", "done"}
          /\ configDisabled \in BOOLEAN
          /\ nameVisible \in BOOLEAN

BackgroundConfigPreserved == (phase = "done" /\ caller = "background" /\ configExcludes) => ~nameVisible
ToolConfigIsolated == (phase = "done" /\ caller = "tool" /\ configExcludes) => nameVisible
=====================================================================================
