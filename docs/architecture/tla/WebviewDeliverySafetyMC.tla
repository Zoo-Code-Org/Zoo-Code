---- MODULE WebviewDeliverySafetyMC ----
EXTENDS WebviewDeliverySafety
RequireDelivery(sent) == sent
TrustPrepared(sent) == TRUE
BindAsk(before, after) == before /\ after
TrustInitialAsk(before, after) == before
FlushDeferred(pending) == pending
DropDeferred(pending) == FALSE
====
