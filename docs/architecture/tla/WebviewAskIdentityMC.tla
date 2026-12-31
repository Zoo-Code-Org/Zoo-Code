---- MODULE WebviewAskIdentityMC ----
EXTENDS WebviewAskIdentity

CONSTANTS NoTaskFence, NoAskFence, DropText

Match == (NoTaskFence \/ currentTask = submittedTask) /\
         (NoAskFence \/ currentAsk = submittedAsk)

ResolveReply ==
    /\ submitted
    /\ outcome = "none"
    /\ outcome' = IF pending /\ Match THEN "delivered" ELSE "rejected"
    /\ wrongDelivery' = (pending /\ Match /\
                         (currentTask # submittedTask \/ currentAsk # submittedAsk))
    /\ lostText' = (submittedText /\ ~(pending /\ Match) /\ DropText)
    /\ pending' = IF pending /\ Match THEN FALSE ELSE pending
    /\ UNCHANGED <<currentTask, currentAsk, submitted, submittedTask,
                  submittedAsk, submittedText>>

Next == Submit \/ SwitchTask \/ NextAsk \/ Supersede \/ Settle \/ ResolveReply
Spec == Init /\ [][Next]_vars
====
