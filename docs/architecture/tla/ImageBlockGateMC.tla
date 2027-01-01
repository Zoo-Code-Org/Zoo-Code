---- MODULE ImageBlockGateMC ----
\* Sabotage: NoSafeFilter drops the safe-set disjunct and keeps the payload guard.
\* Sabotage: LeakyMetadata leaks the payload into the filtered text metadata.
\* Sabotage: BinaryFirst dispatches on the binary detector's answer before the
\* extension-mapped MIME gate - the pre-fix ReadFileTool order (PR #2854 thread).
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

DispatchBinaryFirst(f) ==
    IF f.detected = "binary"
    THEN IF f.mt \notin SafeSet
         THEN [kind |-> "note"]
         ELSE [kind |-> "ingest"]
    ELSE [kind |-> "raw"]

\* Sabotage: the mixed-array pass gates the first block and drops the rest -
\* the formatter stops after its first image (PR #2854 round 2, spec.ts:380).
EmitAllDropAfterFirst ==
    /\ emissions' = [i \in 1..Len(blocks) |-> IF i = 1 THEN BlockGateOf(blocks[1])
                                              ELSE [kind |-> "none", leaks |-> FALSE]]
    /\ formatted' = TRUE
    /\ UNCHANGED <<file, dispatched, block, emission, blocks>>

====
