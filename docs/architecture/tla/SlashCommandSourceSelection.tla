---- MODULE SlashCommandSourceSelection ----
\* Source: getCommand selects a project entry before a global entry.
\* Sink: slash-command open/delete uses the selected entry path.
\* Failure: a project entry selects a same-named global entry.
\* Invariants: present project entries never select global or skill; empty
\* files can be selected; absent project entries can use global.
\* Expectation: fallback on read failure or empty content violates a rule.
\* Cost: safe 16 states pass; Fallback and EmptySkip faults fail at 13 and
\* 16 states. Findings: #3028 Claude and CodeRabbit reviews, 0 covered,
\* 3 added, 1 gap. The model has no skill source or fallback action.
\* Limit: file existence and read outcome are oracles; filesystem identity
\* and linked-root ignore policy are outside this model.
CONSTANTS StopOnProjectEntry, EmptyLoads
VARIABLES present, readable, empty, selected
vars == <<present, readable, empty, selected>>
Init == /\ present \in BOOLEAN
        /\ readable \in BOOLEAN
        /\ empty \in BOOLEAN
        /\ selected = "pending"
Choose == /\ selected = "pending"
          /\ selected' = IF ~present THEN "global"
                         ELSE IF readable /\ (~empty \/ EmptyLoads) THEN "project"
                         ELSE IF StopOnProjectEntry THEN "error" ELSE "global"
          /\ UNCHANGED <<present, readable, empty>>
Next == Choose
Spec == Init /\ [][Next]_vars
TypeOK == /\ present \in BOOLEAN /\ readable \in BOOLEAN /\ empty \in BOOLEAN
          /\ selected \in {"pending", "project", "global", "error"}
NoWrongSource == (present /\ selected # "pending") => selected # "global"
NoFailedFallback == (present /\ ~readable /\ selected # "pending") => selected = "error"
EmptySelectable == (present /\ readable /\ empty /\ selected # "pending") => selected = "project"
AbsentCanUseGlobal == (~present /\ selected # "pending") => selected = "global"
====
