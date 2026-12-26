---- MODULE WebviewDeliverySafetyMC ----
EXTENDS WebviewDeliverySafety
RequireDelivery(sent) == sent
TrustPrepared(sent) == TRUE
UseDelivery(full, sent) == full /\ sent
IgnoreSync(full, sent) == FALSE
FlushDeferred(pending) == pending
DropDeferred(pending) == FALSE
====
