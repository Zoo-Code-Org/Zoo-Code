\* Models Task.ask publication and ChatView buttons for a saving checklist.
\* Expect a rewind to block late publication. A saving automatic approval has no action buttons.
\* Cost: one proposal, one write, and one rewind.
\* TLC checked 12 states. Removing the locked target check revived a deleted proposal.
\* Splitting feedback from approval broke atomicity. Rewind and button controls caught late publication and visible actions.
\* Each modeled approval carries one instruction. Storage tests cover message identity and queue consumption.
---- MODULE TodoApprovalPublish ----
CONSTANTS GuardWrite, SaveFeedback
VARIABLES present, saving, automatic, published, late, durable, feedback, buttons
vars == <<present, saving, automatic, published, late, durable, feedback, buttons>>
ShowButtons(auto) == ~auto
Init == /\ present = TRUE /\ saving = FALSE /\ automatic \in BOOLEAN
        /\ published = FALSE /\ late = FALSE /\ durable = FALSE /\ feedback = FALSE
        /\ buttons = ShowButtons(automatic)
Approve == /\ present /\ ~saving /\ ~published /\ saving' = TRUE /\ buttons' = FALSE
           /\ UNCHANGED <<present, automatic, published, late, durable, feedback>>
Rewind == /\ present /\ present' = FALSE /\ buttons' = FALSE
          /\ durable' = FALSE /\ feedback' = FALSE
          /\ UNCHANGED <<saving, automatic, published, late>>
CanCommit == present \/ ~GuardWrite
CanPublish == present
Done == /\ saving /\ saving' = FALSE
        /\ durable' = CanCommit /\ feedback' = (CanCommit /\ SaveFeedback)
        /\ published' = CanPublish /\ late' = (CanPublish /\ ~present)
        /\ UNCHANGED <<present, automatic, buttons>>
Next == Approve \/ Rewind \/ Done
Spec == Init /\ [][Next]_vars
NoLatePublish == ~late
NoResurrection == durable => present
AtomicFeedback == durable = feedback
NoAutomaticButtons == automatic => ~buttons
====
