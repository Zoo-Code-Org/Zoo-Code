---- MODULE TaskSayArgs ----
\* Models the Task.say(args: SayArgs) argument binding in src/core/task/Task.ts (issue #2057).
\* Source: the positional arguments of a legacy .say( call. Sink: the ClineMessage payload
\*   that say() passes to addToClineMessages, and the lastMessageTs update.
\* Failure: the object form binds a field to the wrong payload key, drops a field, or loses
\*   isNonInteractive, so the emitted chat event differs from the positional call.
\* Invariant SamePayload: for every call shape and message path, the payload key set and
\*   values match the positional mapping.
\* Invariant SameLastMessageTs: the lastMessageTs update matches the positional options default.
\* Oracle: the payload key set per path (plain, partial, complete). Values are not parsed.
\* The model key "type" is the message say value. The constant message type is "say" on both forms.
\* Scope: the addToClineMessages paths. The property test also covers the in-place partial update.
\* Expected before the run: Fixed passes. Swapped and Dropped fail SamePayload.
\*   IgnoredOption fails SameLastMessageTs.
\* Result: Fixed passes in 576 states. Swapped fails SamePayload. Dropped fails SamePayload.
\*   IgnoredOption fails SameLastMessageTs.
\* Replay: the property test src/core/task/__tests__/Task.say-args.spec.ts drives the real
\*   say() on each path. It fails when a field is swapped in the argument binding.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review ratchet: 0 covered, 0 added, 0 gap (no review round yet).

EXTENDS Naturals, TLC

\* Fixed: the object form reads each field at its own index.
\* Swapped: contextCondense and contextTruncation read each other.
\* Dropped: contextTruncation is lost.
\* IgnoredOption: isNonInteractive is always false.
CONSTANT Variant
VARIABLE legacy

Fields ==
    {"type", "text", "images", "partial", "checkpoint", "progressStatus",
     "isNonInteractive", "contextCondense", "contextTruncation"}

\* Legacy positions: 1 type, 2 text, 3 images, 4 partial, 5 checkpoint, 6 progressStatus,
\* 7 options.isNonInteractive, 8 contextCondense, 9 contextTruncation.
PosToField ==
    <<"type", "text", "images", "partial", "checkpoint", "progressStatus",
      "isNonInteractive", "contextCondense", "contextTruncation">>

IndexOf ==
    [f \in Fields |->
        CASE f = "type" -> 1
          [] f = "text" -> 2
          [] f = "images" -> 3
          [] f = "partial" -> 4
          [] f = "checkpoint" -> 5
          [] f = "progressStatus" -> 6
          [] f = "isNonInteractive" -> 7
          [] f = "contextCondense" -> 8
          [] f = "contextTruncation" -> 9]

\* Optional fields that take a name value when set. partial and isNonInteractive are Boolean.
Optional == Fields \ {"type", "partial", "isNonInteractive"}

\* A set field holds its field name as value. An absent field holds "unset".
\* partial and isNonInteractive hold "true", "false", or "unset".
Inputs ==
    {[i \in 1..9 |->
        IF i = 1 THEN "type"
        ELSE IF i = 4 THEN pv
        ELSE IF i = 7 THEN nv
        ELSE IF PosToField[i] \in S THEN PosToField[i]
        ELSE "unset"]
     : S \in SUBSET Optional, pv \in {"true", "false", "unset"}, nv \in {"true", "false", "unset"}}

\* Value of field f under the object form.
BoundValue(c, f) ==
    CASE Variant = "Swapped" /\ f = "contextCondense" -> c[IndexOf["contextTruncation"]]
      [] Variant = "Swapped" /\ f = "contextTruncation" -> c[IndexOf["contextCondense"]]
      [] Variant = "Dropped" /\ f = "contextTruncation" -> "unset"
      [] Variant = "IgnoredOption" /\ f = "isNonInteractive" -> "false"
      [] OTHER -> c[IndexOf[f]]

\* The partial argument picks the path: partial true, partial false, or partial unset.
Path(c) ==
    CASE c[4] = "unset" -> "plain"
      [] c[4] = "true" -> "partial"
      [] OTHER -> "complete"

\* Keys of the ClineMessage built by addToClineMessages for each path.
EmittedKeys(path) ==
    CASE path = "partial" -> {"type", "text", "images", "partial", "contextCondense", "contextTruncation"}
      [] path = "complete" -> {"type", "text", "images", "contextCondense", "contextTruncation"}
      [] OTHER -> {"type", "text", "images", "checkpoint", "contextCondense", "contextTruncation"}

\* Valid inputs only.
Init == legacy \in Inputs
Next == UNCHANGED legacy
Spec == Init /\ [][Next]_legacy

TypeOK == legacy \in Inputs

SamePayload ==
    [k \in EmittedKeys(Path(legacy)) |-> BoundValue(legacy, k)]
    = [k \in EmittedKeys(Path(legacy)) |-> legacy[IndexOf[k]]]

\* say() updates lastMessageTs when options.isNonInteractive is not true.
\* The old default options = {} makes an absent option count as not true.
TouchPositional == legacy[IndexOf["isNonInteractive"]] # "true"
TouchObject == BoundValue(legacy, "isNonInteractive") # "true"
SameLastMessageTs == TouchObject = TouchPositional

====
