---- MODULE TaskTranscriptRowsMC ----
\* Source: Task ask, say and API writes, and ClineProvider's new delegated result.
\* Sink: webview row identity and the cutoff used to rewind API history.
\* PR 3183, discussion_r5049833582 and discussion_r5050446460.
\* Expect shared ordering to hold across API saves, partial updates, and rewind.
\* PR 3183, discussion_r5050601179. A new result must follow saved parent rows.
\* The base passed with 474 states. All six fault cases failed. TLC took under one minute.
EXTENDS Integers, Sequences

\* PR 3183, pullrequestreview-6501702019. Imported invalid timestamps must not affect the clock.
\* PoisonedImport fails after 3 states. The Task and provider tests replay nonnumeric import data.
VARIABLES clock, keys, partial, high, allocated
Vars == <<clock, keys, partial, high, allocated>>
Init == clock = 1 /\ keys = <<>> /\ partial = 0 /\ high = 0 /\ allocated = 0
NewKey == IF clock > high THEN clock ELSE high + 1
RetainedHigh == IF Len(keys) = 0 THEN 0 ELSE keys[Len(keys)]
RetainedKey == IF clock > RetainedHigh THEN clock ELSE RetainedHigh + 1
SayKey == NewKey
ApiTurnKey == NewKey
HandoffKey == RetainedKey
WallClockApiKey == clock
WallClockSayKey == clock
WallClockHandoffKey == clock
ImportedInvalidHigh == high
PoisonedHigh == -1
AcceptInvalidHistory == /\ high' = ImportedInvalidHigh /\ UNCHANGED <<clock, keys, partial, allocated>>

MaxTimestamp == 5
KeyCanBeWritten(key) == key <= MaxTimestamp
WriteAnyKey(key) == TRUE

AppendRow(key, partialIndex) ==
    /\ allocated < 4 /\ KeyCanBeWritten(key) /\ keys' = Append(keys, key) /\ allocated' = allocated + 1
    /\ high' = IF key > high THEN key ELSE high
    /\ partial' = partialIndex /\ UNCHANGED clock
Tick == /\ clock < 3 /\ clock' = clock + 1 /\ UNCHANGED <<keys, partial, high, allocated>>
Finalize == /\ partial # 0 /\ partial' = 0 /\ UNCHANGED <<clock, keys, high, allocated>>
Rewind(n) == /\ n < Len(keys) /\ keys' = SubSeq(keys, 1, n)
             /\ partial' = IF partial <= n THEN partial ELSE 0
             /\ UNCHANGED <<clock, high, allocated>>
Next ==
    \/ Tick \/ Finalize \/ AcceptInvalidHistory \/ \E n \in 0..Len(keys) : Rewind(n)
    \/ AppendRow(ApiTurnKey, partial)
    \/ \E key \in {NewKey, SayKey}, pending \in BOOLEAN :
          AppendRow(key, IF pending THEN Len(keys) + 1 ELSE 0)
    \* The provider reads persisted parent histories from a closed task.
    \/ /\ high = RetainedHigh /\ AppendRow(HandoffKey, 0)
Spec == Init /\ [][Next]_Vars
\* PR 3183, discussion_r5050865188. A written key must be accepted on reload.
\* WriteExhaustedKey fails after 202 states. Runtime tests check the last supported key across reload.
KeysWithinRange == \A i \in 1..Len(keys) : keys[i] <= MaxTimestamp
UsableClock == high >= 0
OrderedHistory == \A i, j \in 1..Len(keys) : i < j => keys[i] < keys[j]
UniqueRows == \A i, j \in 1..Len(keys) : i # j => keys[i] # keys[j]
AllocationAdvances == [][allocated' > allocated => high' > high]_Vars

====
