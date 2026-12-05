---- MODULE ImageBlockGateMC ----
\* Sabotage: NoSafeFilter drops the safe-set disjunct and keeps the payload guard.
\* Sabotage: LeakyMetadata leaks the payload into the filtered text metadata.
EXTENDS ImageBlockGate

GateNoSafeFilter ==
    IF block.st = "base64" /\ block.shape = "valid"
    THEN [kind |-> "image", leaks |-> FALSE]
    ELSE IF block.st = "base64"
    THEN [kind |-> "text", leaks |-> FALSE]
    ELSE [kind |-> "skip", leaks |-> FALSE]

GateLeakyMetadata ==
    IF block.st = "base64" /\ block.mt \in SafeSet /\ block.shape = "valid"
    THEN [kind |-> "image", leaks |-> FALSE]
    ELSE IF block.st = "base64"
    THEN [kind |-> "text", leaks |-> TRUE]
    ELSE [kind |-> "skip", leaks |-> FALSE]
====
