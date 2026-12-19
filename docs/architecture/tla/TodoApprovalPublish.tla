\* Models Task.ask publication and ChatView buttons for a saving checklist.
\* Expect a rewind to block late publication. A saving automatic approval has no action buttons.
\* Cost: one proposal, one write, and one rewind.
---- MODULE TodoApprovalPublish ----
VARIABLES present, saving, automatic, published, late, buttons
vars == <<present, saving, automatic, published, late, buttons>>
ShowButtons(auto) == ~auto
Init == /\ present = TRUE /\ saving = FALSE /\ automatic \in BOOLEAN
        /\ published = FALSE /\ late = FALSE /\ buttons = ShowButtons(automatic)
Approve == /\ present /\ ~saving /\ ~published /\ saving' = TRUE /\ buttons' = FALSE
           /\ UNCHANGED <<present, automatic, published, late>>
Rewind == /\ present /\ present' = FALSE /\ buttons' = FALSE
          /\ UNCHANGED <<saving, automatic, published, late>>
CanPublish == present
Done == /\ saving /\ saving' = FALSE
        /\ published' = CanPublish /\ late' = (CanPublish /\ ~present)
        /\ UNCHANGED <<present, automatic, buttons>>
Next == Approve \/ Rewind \/ Done
Spec == Init /\ [][Next]_vars
NoLatePublish == ~late
NoAutomaticButtons == automatic => ~buttons
====
