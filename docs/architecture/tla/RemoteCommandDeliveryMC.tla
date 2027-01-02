---- MODULE RemoteCommandDeliveryMC ----
\* Model-checking settings for RemoteCommandDelivery. Each config replaces a guard or action of the spec with one of
\* these. The base config replaces nothing.
EXTENDS RemoteCommandDelivery

\* A retry goes by what is open now.
ForgetFirstTry == "none"
\* A command that began a change leaves no final result, or only does so when it then failed.
ForgetResult(result) == "unfinished"
ForgetFailure(result) == IF result = "failed" THEN "unfinished" ELSE result
\* The same, only for the end of a session.
ForgetEnd(result) == IF result = "failed" /\ kind = "end" THEN "unfinished" ELSE result
AnyCanFail == TRUE
\* A start or resume closes whichever task is open.
ReplaceAny == kind \in {"message", "switch", "stop"}
\* It closes the task that is open when its turn comes.
TargetAtBegin(d) == open
\* A redelivery goes by its own arrival.
LastArrival(d) == IF kind = "replace" THEN seen[d] ELSE Meant(d)
\* A switch that names no task changes the one that is open when its turn comes.
SwitchAtBegin(d) == IF kind = "switch" THEN open ELSE Meant(d)
NoWait == FALSE
NoSessionCheck(d) == TRUE
DoubleResult(rejected) == IF rejected THEN 2 ELSE 1
\* The end of a session reports its own result, and the shared report at the end does so again.
DoubleEnd == IF kind = "end" THEN 2 ELSE 1

\* The text goes before the mode.
TextFirst(d) ==
    /\ pc[d] = "preparing" /\ kind = "message" /\ MaySend(d) /\ Send(d, open)
    /\ pc' = [pc EXCEPT ![d] = "changed"]
    /\ UNCHANGED <<Rest, record, first, changes, landed, told, lied>>

\* A wait between the check and the send: the task was bound before it.
AwaitAfterCheck(d) ==
    /\ kind = "message" /\ UNCHANGED <<Rest, first, changes, record, told, lied>>
    /\ \/ /\ pc[d] = "changed" /\ MaySend(d)
          /\ pc' = [pc EXCEPT ![d] = "checked"] /\ UNCHANGED <<texts, touched, late, stray, landed>>
       \/ /\ pc[d] = "checked" /\ Send(d, first) /\ landed' = TRUE
          /\ pc' = [pc EXCEPT ![d] = "landed"]
====
