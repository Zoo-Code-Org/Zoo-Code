\* Models checkpointRestore and Task.overwriteClineMessages.
\* Expect a failed edit rewind to leave the prior request unable to proceed.
\* Expect a failed chat write to leave the original chat in memory.
\* TLC found seven states. Both fault configs violated their invariants.
\* Preparation cost not measured. TLC checked each config in under one second.
\* Review ratchet, PR #2742: covered 1 (stop), added 1 (rollback), gap 1 (mentions).
\* Task.persistence.spec.ts covers the pending ask, chat retry, and mentions.
---- MODULE CheckpointRewind ----

CONSTANT SkipStop, DropChatOnFailure
VARIABLES stage, live, chat, canRestart
vars == <<stage, live, chat, canRestart>>

Init ==
    /\ stage = "ready"
    /\ live = TRUE
    /\ chat = "original"
    /\ canRestart = FALSE

Prepare ==
    /\ stage = "ready"
    /\ stage' = "prepared"
    /\ live' = SkipStop
    /\ UNCHANGED <<chat, canRestart>>

ResetWorkspace ==
    /\ stage = "prepared"
    /\ stage' = "rewound"
    /\ UNCHANGED <<live, chat, canRestart>>

FinishChat(saved) ==
    /\ stage = "rewound"
    /\ stage' = IF saved THEN "chatSaved" ELSE "chatFailed"
    /\ chat' = IF saved \/ DropChatOnFailure THEN "rewound" ELSE chat
    /\ UNCHANGED <<live, canRestart>>

FinishApi(saved) ==
    /\ stage = "chatSaved"
    /\ stage' = IF saved THEN "completed" ELSE "apiFailed"
    /\ canRestart' = saved
    /\ UNCHANGED <<live, chat>>

Next ==
    \/ Prepare
    \/ ResetWorkspace
    \/ \E saved \in BOOLEAN : FinishChat(saved) \/ FinishApi(saved)
Spec == Init /\ [][Next]_vars

FailedRestoreStopsAsk == stage \in {"chatFailed", "apiFailed"} => ~live
FailedChatRestoresMemory == stage = "chatFailed" => chat = "original"
RestartOnlyAfterBothWrites == canRestart => stage = "completed"
====
