---- MODULE TaskTranscriptRowsMC ----
\* Source: Task.askWithShadowState and Task.say. Sink: the timestamp used to update a webview row.
\* Failure: an ask and a say share a row key. Finalizing a partial row must preserve its key.
\* PR 3183, discussion_r5049833582. Expect the shared allocator to pass and wall-clock says to fail.
\* TLC: the base passes with 43 states. Wall-clock says collide after 10 states.
\* Wall-clock API turns break ordering after 9 states. Cost: under one minute.
EXTENDS Naturals, Sequences

VARIABLES clock, keys, partial
Vars == <<clock, keys, partial>>
Init == clock = 1 /\ keys = <<>> /\ partial = FALSE
NewKey == IF Len(keys) = 0 THEN clock ELSE
             IF clock > keys[Len(keys)] THEN clock ELSE keys[Len(keys)] + 1
SayKey == NewKey
ApiTurnKey == NewKey
WallClockApiKey == clock
WallClockSayKey == clock

AppendRow(key, pending) == /\ Len(keys) < 3 /\ keys' = Append(keys, key)
                           /\ partial' = pending /\ UNCHANGED clock
Tick == /\ clock < 3 /\ clock' = clock + 1 /\ UNCHANGED <<keys, partial>>
Finalize == /\ partial /\ partial' = FALSE /\ UNCHANGED <<clock, keys>>
Next == Tick \/ Finalize \/ AppendRow(ApiTurnKey, FALSE) \/ \E pending \in BOOLEAN : AppendRow(NewKey, pending) \/ AppendRow(SayKey, pending)
Spec == Init /\ [][Next]_Vars
\* PR 3183, discussion_r5050446460. A later API turn must sort after its transcript cutoff.
OrderedHistory == \A i, j \in 1..Len(keys) : i < j => keys[i] < keys[j]
UniqueRows == \A i, j \in 1..Len(keys) : i # j => keys[i] # keys[j]

====
