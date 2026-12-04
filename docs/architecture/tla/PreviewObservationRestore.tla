---- MODULE PreviewObservationRestore ----
\* Models the observation a tool call records for a path, the diff-view preview that
\* snapshots it, the save that restores it before the guarded write, and the withdrawal
\* the call performs when it published nothing. Source: the entry object the registry
\* holds for a path (ObservationRegistry.observe, get and forget). Sink: a later targeted
\* edit that publishes content no model read justified. Named code: DiffViewProvider.open
\* snapshots the entry; DiffViewProvider.saveChanges restores it for an edit save;
\* guardedWrite publishes against it; ApplyPatchTool and ApplyDiffTool forget only the exact
\* object their own read stored; DiffViewProvider.reset withdraws the preview's own. The
\* lock, the write and what a token means are oracles.

\* Scope and input rules. The two reads run only before the save restores; a read between
\* the restore and the guard's lookup is another race. A read names the version the file had
\* when it read, and a version the file once had never comes back. A full-file replacement
\* is not modeled, so completeness plays no part here.

\* Failures this change must prevent, one sentence each:
\*   F1 A save that re-states values which are already current replaces the object a read
\*      stored, so the withdrawal keyed to that object matches nothing, and a partial
\*      observation from a save that published nothing authorizes a later targeted edit.
\*   F2 A withdrawal keyed on values rather than on the stored object discards an entry a
\*      model read earned.
\*   F3 A save that never restores lets the write's compare run against a version the
\*      snapshot did not name, not the version its own content came from.
\*   F4 The withdrawal is dropped, so the entry the call's own read left behind stays as
\*      authority for a later edit.

\* Invariants, each the opposite of one failure: NoOrphanAuthority (F1, F4),
\* WithdrawKeepsEarnedEntry (F2), CasRunsOnSnapshotValues (F3). TypeOK bounds the state.

\* Modes name the code, not the model. Fixed is the shipped rule: the save restores only
\* when the current entry differs from the snapshot. Parent is the rule it replaces, which
\* mints a new entry every time. NoRestore sabotages the restore away. NoWithdraw
\* sabotages the withdrawal away. WithdrawByValue keys the withdrawal to the stored
\* values instead of to the stored object.

\* Expected before the run (written after reading the thread and the fix, before running any
\* config): the primary is clean by shape - the restore leaves the read's own object in
\* place whenever the values already match, so the keyed withdrawal reaches it, and any
\* entry that survives a save names values a model read or a publish earned. Parent is
\* expected to violate NoOrphanAuthority, which is the finding; WithdrawByValue
\* WithdrawKeepsEarnedEntry; NoRestore CasRunsOnSnapshotValues; NoWithdraw
\* NoOrphanAuthority. One null result is expected: a restore that compares the version only
\* should be indistinguishable here, because completeness gates only a full-file replacement.

\* Actual after the run (check.sh PreviewObservationRestore, RC 0, each config in seconds
\* on one thread): the primary passes, 863 distinct states. Parent violates
\* NoOrphanAuthority (486 states), NoWithdraw the same invariant (417), NoRestore
\* CasRunsOnSnapshotValues (340) and WithdrawByValue WithdrawKeepsEarnedEntry (91). Every
\* counterexample replays onto a real code shape: the rule this change replaces, a finally
\* that forgets nothing, a save that never restores, and a withdrawal keyed by value that
\* drops a read's own entry. Two earlier primary violations replayed to gaps in the model,
\* not in the code, and were closed by input rules instead of by weakening an invariant:
\* a save could run before any preview ran, and a read could name a version the file never
\* had, which let a version come back after it had moved on. The expected null result held:
\* drop the completeness term from differs and the same config still passes (815 states),
\* so this model cannot tell the shipped test from a version-only test. That is the gap
\* recorded above, and a unit spec row is what holds it.
\* Review ratchet for PR 1918: added 3 invariants and 4 sabotage modes from thread
\* 4477041831. Covered 0: no earlier spec here named this subsystem - ReadIdentityBinding
\* models where a read's version comes from, not who may act on it. Gap 1: the
\* completeness a restore carries cannot be expressed in this model at all.

EXTENDS TLC

Ids == {"tool", "preview", "look", "back", "pub"}
Vals == {"disk", "other"}
NoEntry == "none"
NoVer == "none"
AllIds == Ids \cup {NoEntry}
AllVals == Vals \cup {NoVer}

CONSTANT Mode

VARIABLES regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
          snapSet, snapVer, snapComplete, diskVer, moved, saveRan, casRan, casVer,
          published, withdrew, toreDown, droppedId, harm

vars == <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
          snapSet, snapVer, snapComplete, diskVer, moved, saveRan, casRan, casVer,
          published, withdrew, toreDown, droppedId, harm>>

\* Groups the state so each action names what it leaves alone in one or two lines.
entryParts == <<regId, regVer, regComplete, minted>>
lookParts == <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer, earned>>
callParts == <<saveRan, casRan, casVer, published, withdrew, toreDown, droppedId, harm, moved>>

Init ==
  /\ regId = NoEntry /\ regVer = "disk" /\ regComplete = FALSE
  /\ minted = {} /\ earned = {}
  /\ toolId = NoEntry /\ toolVer = "disk" /\ toolComplete = FALSE
  /\ snapSet = FALSE /\ snapVer = "disk" /\ snapComplete = FALSE
  /\ diskVer = "disk" /\ moved = FALSE
  /\ saveRan = FALSE /\ casRan = FALSE /\ casVer = NoVer
  /\ published = FALSE /\ withdrew = FALSE /\ toreDown = FALSE
  /\ droppedId = NoEntry /\ harm = FALSE

Withdraws(entry) == IF entry # NoEntry THEN /\ droppedId' = entry
                                                /\ regId' = NoEntry
                                         ELSE UNCHANGED <<regId, droppedId>>

\* The tool's hunk read records the version it read. It is the tool's own reading, not a
\* read the model made, so it earns nothing here, and it is always partial.
ToolRead ==
  /\ ~saveRan
  /\ "tool" \notin minted
  /\ regId' = "tool" /\ regVer' = diskVer /\ regComplete' = FALSE
  /\ toolId' = "tool" /\ toolVer' = diskVer /\ toolComplete' = FALSE
  /\ minted' = minted \cup {"tool"}
  /\ UNCHANGED <<snapSet, snapVer, snapComplete, diskVer, earned>>
  /\ UNCHANGED callParts

\* A read the model made earns the version it read: that is what a later targeted edit may
\* draw authority from. It read the whole file, or a view of it.
ModelRead ==
  /\ ~saveRan
  /\ "look" \notin minted
  /\ regId' = "look" /\ regVer' = diskVer /\ regComplete' \in BOOLEAN
  /\ earned' = earned \cup {diskVer}
  /\ minted' = minted \cup {"look"}
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer>>
  /\ UNCHANGED callParts

\* open(): the preview looks the current version up. With an entry already there it records
\* nothing of its own and snapshots that entry's values. With none it records its own look,
\* and the snapshot stays unset, which is what makes the save drop the entry.
PreviewOpen ==
  /\ ~snapSet
  /\ IF regId = NoEntry
       THEN /\ "preview" \notin minted
             /\ regId' = "preview" /\ regVer' = diskVer /\ regComplete' = FALSE
             /\ minted' = minted \cup {"preview"}
             /\ UNCHANGED <<snapSet, snapVer, snapComplete>>
       ELSE /\ snapSet' = TRUE /\ snapVer' = regVer /\ snapComplete' = regComplete
             /\ UNCHANGED entryParts
  /\ UNCHANGED <<toolId, toolVer, toolComplete, diskVer, earned>>
  /\ UNCHANGED callParts

\* Someone else wrote the file: the version on disk moves once and never back.
DiskMoves ==
  /\ ~moved
  /\ diskVer' \in (Vals \ {diskVer})
  /\ moved' = TRUE
  /\ UNCHANGED <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
                 snapSet, snapVer, snapComplete>>
  /\ UNCHANGED <<saveRan, casRan, casVer, published, withdrew, toreDown, droppedId, harm>>

\* The edit save's restore. differs is the shipped test: the entry that is current right
\* now is not already the snapshot, counting both the version and the completeness.
SaveRestore ==
  /\ ~saveRan
  /\ snapSet
  /\ LET differs == regId = NoEntry \/ regVer # snapVer \/ regComplete # snapComplete
          mintsBack == CASE Mode = "Parent" -> TRUE
                        [] Mode = "NoRestore" -> FALSE
                        [] OTHER -> differs
     IN IF mintsBack
          THEN /\ "back" \notin minted
                /\ regId' = "back" /\ regVer' = snapVer /\ regComplete' = snapComplete
                /\ minted' = minted \cup {"back"}
          ELSE UNCHANGED entryParts
  /\ saveRan' = TRUE
  /\ UNCHANGED <<snapSet, snapVer, snapComplete, toolId, toolVer, toolComplete, diskVer, earned>>
  /\ UNCHANGED <<casRan, casVer, published, withdrew, toreDown, droppedId, harm, moved>>

\* An edit save with no prior observation drops the preview's own entry, so the
\* unobserved-edit guard refuses the write instead of authorizing it.
SaveForgets ==
  /\ ~saveRan
  /\ ~snapSet
  /\ "preview" \in minted
  /\ Withdraws(IF regId = "preview" THEN regId ELSE NoEntry)
  /\ saveRan' = TRUE
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned>>
  /\ UNCHANGED <<casRan, casVer, published, withdrew, toreDown, harm, moved>>

\* The guarded write's compare passes on the entry the restore left, the publish lands,
\* and the publish earns the version it wrote.
GuardedCommit ==
  /\ saveRan
  /\ ~published
  /\ ~casRan
  /\ regId # NoEntry /\ regVer = diskVer
  /\ "pub" \notin minted
  /\ regId' = "pub" /\ regVer' = diskVer /\ regComplete' = TRUE
  /\ minted' = minted \cup {"pub"} /\ earned' = earned \cup {diskVer}
  /\ casRan' = TRUE /\ casVer' = regVer /\ published' = TRUE
  /\ UNCHANGED lookParts
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer,
                 saveRan, withdrew, toreDown, droppedId, harm, moved>>

\* The compare passes and the write itself fails, so nothing is published and the entry
\* stays exactly where the restore left it.
WriteFails ==
  /\ saveRan
  /\ ~casRan
  /\ regId # NoEntry /\ regVer = diskVer
  /\ casRan' = TRUE /\ casVer' = regVer
  /\ UNCHANGED entryParts
  /\ UNCHANGED <<toolId, toolVer, toolComplete, snapSet, snapVer, snapComplete, diskVer,
                 earned, saveRan, published, withdrew, toreDown, droppedId, harm, moved>>

\* The call's finally forgets the exact object its own read stored, and only while that
\* object is still the entry the registry holds.
WithdrawByKey ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode \notin {"NoWithdraw", "WithdrawByValue"}
  /\ withdrew' = TRUE
  /\ Withdraws(IF regId = toolId THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, toreDown, harm, moved>>

\* Sabotage: key the withdrawal to the values the read stored instead of to the object.
WithdrawByValues ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode = "WithdrawByValue"
  /\ withdrew' = TRUE
  /\ Withdraws(IF regId # NoEntry /\ regVer = toolVer /\ regComplete = toolComplete
               THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, toreDown, harm, moved>>

\* Sabotage: the call forgets nothing when it published nothing.
WithdrawSkipped ==
  /\ ~withdrew
  /\ saveRan
  /\ Mode = "NoWithdraw"
  /\ withdrew' = TRUE
  /\ UNCHANGED <<regId, regVer, regComplete, minted, droppedId, toolId, toolVer,
                 toolComplete, snapSet, snapVer, snapComplete, diskVer, earned, casRan,
                 casVer, published, saveRan, toreDown, harm, moved>>

\* reset(): the session's own teardown withdraws the entry its preview recorded, while that
\* very entry is still the one the registry holds.
ResetWithdraws ==
  /\ ~toreDown
  /\ saveRan
  /\ "preview" \in minted
  /\ toreDown' = TRUE
  /\ Withdraws(IF regId = "preview" THEN regId ELSE NoEntry)
  /\ UNCHANGED <<regVer, regComplete, minted, toolId, toolVer, toolComplete, snapSet,
                 snapVer, snapComplete, diskVer, earned, saveRan, casRan, casVer,
                 published, withdrew, harm, moved>>

\* The sink: once the call has torn down, a later targeted edit draws authority from
\* whatever entry the registry holds, so it publishes only when that entry names the
\* version on disk.
LaterEdit ==
  /\ withdrew /\ toreDown
  /\ regId # NoEntry /\ regVer = diskVer
  /\ harm' = (harm \/ (regVer \notin earned))
  /\ UNCHANGED <<regId, regVer, regComplete, minted, earned, toolId, toolVer, toolComplete,
                 snapSet, snapVer, snapComplete, diskVer, saveRan, casRan, casVer,
                 published, withdrew, toreDown, droppedId, moved>>

Next ==
  \/ ToolRead
  \/ ModelRead
  \/ PreviewOpen
  \/ DiskMoves
  \/ SaveRestore
  \/ SaveForgets
  \/ GuardedCommit
  \/ WriteFails
  \/ WithdrawByKey
  \/ WithdrawByValues
  \/ WithdrawSkipped
  \/ ResetWithdraws
  \/ LaterEdit

Spec == Init /\ [][Next]_vars

\* Bounds every variable to the small domain the configs fix.
TypeOK ==
  /\ regId \in AllIds /\ regVer \in Vals /\ regComplete \in BOOLEAN
  /\ minted \subseteq Ids /\ earned \subseteq Vals
  /\ toolId \in AllIds /\ toolVer \in Vals /\ toolComplete \in BOOLEAN
  /\ snapSet \in BOOLEAN /\ snapVer \in Vals /\ snapComplete \in BOOLEAN
  /\ diskVer \in Vals /\ moved \in BOOLEAN /\ saveRan \in BOOLEAN
  /\ casRan \in BOOLEAN /\ casVer \in AllVals /\ published \in BOOLEAN
  /\ withdrew \in BOOLEAN /\ toreDown \in BOOLEAN /\ droppedId \in AllIds
  /\ harm \in BOOLEAN

\* F1, F4: no later targeted edit draws authority from a version that neither a model read
\* nor a publish earned.
NoOrphanAuthority == ~harm

\* F2: the withdrawal never discards an entry a model read or a publish earned.
WithdrawKeepsEarnedEntry == droppedId \notin {"look", "pub"}

\* F3: the compare the save ran named the version the snapshot carried, so the accepted
\* write was checked against the version its own content was built on.
CasRunsOnSnapshotValues == casRan /\ snapSet => casVer = snapVer

====