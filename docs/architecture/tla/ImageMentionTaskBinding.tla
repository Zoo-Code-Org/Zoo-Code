--------------------------- MODULE ImageMentionTaskBinding ---------------------------
\* Source: a reply or queue message starts an image scan for one Task.
\* Sink: the handler sends the result to its receiving Task after the scan.
\* Failure: an attachment goes to another Task, or a switch silently loses the draft.
\* Invariants: no cross-Task send; a rejected send restores the user's draft.
\* Expected: unbound and silent-drop faults find task-switch counterexamples.
\* Cost: safe 5 states; unbound and silent-drop faults 5 each.
\* Findings: #2999 Claude Medium, 2 added.

CONSTANTS BindTask, RestoreDraft
VARIABLES phase, activeTask, capturedTask, sentTo, restored
vars == <<phase, activeTask, capturedTask, sentTo, restored>>

Init == /\ phase = "start"
        /\ activeTask = "A"
        /\ capturedTask = "none"
        /\ sentTo = "none"
        /\ restored = FALSE

StartScan == /\ phase = "start"
             /\ capturedTask' = activeTask
             /\ phase' = "scanning"
             /\ UNCHANGED <<activeTask, sentTo, restored>>

SwitchTask == /\ phase = "scanning"
              /\ activeTask' = "B"
              /\ UNCHANGED <<phase, capturedTask, sentTo, restored>>

Send == /\ phase = "scanning"
        /\ phase' = "done"
        /\ IF activeTask = capturedTask
              THEN /\ sentTo' = activeTask
                   /\ restored' = FALSE
              ELSE IF BindTask
                   THEN /\ sentTo' = "none"
                        /\ restored' = RestoreDraft
                   ELSE /\ sentTo' = activeTask
                        /\ restored' = FALSE
        /\ UNCHANGED <<activeTask, capturedTask>>

Next == StartScan \/ SwitchTask \/ Send
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"start", "scanning", "done"}
          /\ activeTask \in {"A", "B"}
          /\ capturedTask \in {"none", "A", "B"}
          /\ sentTo \in {"none", "A", "B"}
          /\ restored \in BOOLEAN
NoCrossTaskSend == sentTo # "none" => sentTo = capturedTask
NoSilentLoss == phase = "done" => sentTo # "none" \/ restored
===============================================================================
