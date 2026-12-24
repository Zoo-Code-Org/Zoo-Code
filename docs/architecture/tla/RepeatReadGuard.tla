---- MODULE RepeatReadGuard ----
\* Source: presentAssistantMessage feeds every complete tool_use block to
\* ToolRepetitionDetector.check (src/core/tools/ToolRepetitionDetector.ts).
\* Sink: the detector decision lets the tool execute or blocks it with an
\* error result. Only the read_file path streak is modeled here.
\* Failure (#2141): the shipped guard compared the full call arguments.
\* Repeated reads of one file with different line anchors reset the
\* streak, so nothing fired and the model looped on one file until the
\* request window filled.
\* Failure sentence: the repeat-read guard fails to fire within a single
\* call sequence, so the model can loop on one file until the request
\* window is exhausted.
\* Invariants: SamePathReadsBounded caps consecutive executed same-path
\* reads at SoftLimit when it is on (and at HardLimit otherwise).
\* ForwardPagesAllowed keeps paging through one file unblocked: a read
\* past the highest anchor already requested is progress, not a loop.
\* WritesNeverBlocked keeps the guard read-only: a write call is never
\* blocked by this streak, so normal repeated edits to one file stay.
\* Expectations before the run: base (fixed) passes all three. Defect
\* (streak keyed on the full call, the shipped behavior) violates
\* SamePathReadsBounded on the third same-path read at rotating
\* anchors (SoftLimit 2). Unscoped (streak counts every tool) violates
\* WritesNeverBlocked with three writes to one file. NoForwardExempt
\* (path streak without the forward-page rule) violates
\* ForwardPagesAllowed.
\* Config modes: fixed = streak keyed on the file path for reads, with
\* forward pages cleared (the fix); defect = streak keyed on the full
\* call, the shipped #2141 behavior; unscoped = path streak that counts
\* every tool, a guard that lost its read-only scope; noForwardExempt =
\* path streak that counts forward pages too, a guard that blocks normal
\* paging.
\* State: lastKey holds the streak key of the previous call and NoKey
\* when the previous call was out of scope. This mirrors the code: any
\* non-read call resets the path streak, so a read that follows a write
\* starts a fresh streak. maxAnchor is the highest line requested in the
\* current streak, and lastForward records whether the last call was a
\* forward page.
\* Limits mirror the repo defaults: SoftLimit 2, HardLimit 3.
\* Findings: the defect mode reproduces the type of loop in the #2141
\* screenshots (one file read at rotating anchors, each call a fresh
\* full-call key). The model uses three anchors, {1, 2, 3}, not the
\* screenshot line numbers (2042, 2010, 439): the line values do not
\* change the behavior, only their rotation does. The noForwardExempt
\* mode reproduces the paging block: the third page is soft blocked.
\* No false alarm recorded.
\* Cost: base 28 distinct states (depth 5, ~1 s); NoPathStreak 45
\* states; NoReadScope 49 states; NoForwardExempt 22 states.
\* A draft of this model kept the write's key in lastCall, which let a
\* read after a same-path write continue the streak; the oracle in the
\* property test resets on any non-read call, so lastKey is scoped the
\* same way.
\* Not modeled: other tools, MCP calls, approval flow, config edits, and
\* the exact-match streak of the shipped guard (subsumed: same args
\* share a path).
\* Ratchet: 0 covered, 1 added (forward-page progress and the SoftLimit
\* bound, review threads 4972243647 and 4972243650), 0 gap.

EXTENDS Naturals, FiniteSets

CONSTANTS Mode, SoftLimit, HardLimit

Tools == {"read_file", "write_file"}
Paths == {"f1", "f2"}
Anchors == {1, 2, 3}
Call == [tool: Tools, path: Paths, anchor: Anchors]

\* The streak key. Fixed and unscoped: the file path. Defect: the full
\* call, so a changed anchor resets the streak (#2141).
KeyOf(c) == IF Mode = "defect"
    THEN <<c.tool, c.path, c.anchor>>
    ELSE c.path
KeyDomain == IF Mode = "defect"
    THEN {<<c.tool, c.path, c.anchor>> : c \in Call}
    ELSE Paths
NoKey == IF Mode = "defect"
    THEN <<"none", "none", 0>>
    ELSE "none"

\* Fixed and noForwardExempt scope the streak to read_file only.
\* Defect scopes every tool and keys on the full call (the shipped
\* #2141 behavior). Unscoped lets every tool join the path-keyed
\* streak.
Scoped(c) == IF Mode \in {"fixed", "noForwardExempt"} THEN c.tool = "read_file" ELSE TRUE

VARIABLES lastKey, pathStreak, execStreak, lastExecPath, sink, sinkTool, maxAnchor, lastForward
vars == <<lastKey, pathStreak, execStreak, lastExecPath, sink, sinkTool, maxAnchor, lastForward>>

Max(a, b) == IF a > b THEN a ELSE b

\* A forward page is a read of the same key past maxAnchor, the highest
\* line requested in this streak. It is progress, so it clears the
\* streak. noForwardExempt drops that clearing rule but still records
\* the page, so ForwardPagesAllowed can see the block.
Forward(c) ==
    /\ Scoped(c)
    /\ c.tool = "read_file"
    /\ KeyOf(c) = lastKey
    /\ c.anchor > maxAnchor
Progress(c) == Mode /= "noForwardExempt" /\ Forward(c)

TypeOK ==
    /\ lastKey \in KeyDomain \cup {NoKey}
    /\ pathStreak \in 0..HardLimit
    /\ execStreak \in 0..(HardLimit + 1)
    /\ lastExecPath \in Paths \cup {"none"}
    /\ sink \in {"allow", "soft", "hard", "none"}
    /\ sinkTool \in Tools \cup {"none"}
    /\ maxAnchor \in Anchors \cup {0}
    /\ lastForward \in BOOLEAN

Init ==
    /\ lastKey = NoKey
    /\ pathStreak = 0
    /\ execStreak = 0
    /\ lastExecPath = "none"
    /\ sink = "none"
    /\ sinkTool = "none"
    /\ maxAnchor = 0
    /\ lastForward = FALSE

Present(c) ==
    LET key == KeyOf(c)
        scoped == Scoped(c)
        progress == Progress(c)
        inc == IF (scoped /\ key = lastKey /\ ~progress) THEN pathStreak + 1 ELSE 0
        decision ==
            IF (HardLimit > 0 /\ inc >= HardLimit) THEN "hard"
            ELSE IF (SoftLimit > 0 /\ inc >= SoftLimit) THEN "soft"
            ELSE "allow"
        exec == decision = "allow"
        isRead == c.tool = "read_file"
    IN
        /\ pathStreak' = IF decision = "hard" THEN 0 ELSE inc
        /\ lastKey' =
            IF decision = "hard" THEN NoKey
            ELSE IF scoped THEN key ELSE NoKey
        /\ sink' = decision
        /\ sinkTool' = c.tool
        /\ maxAnchor' =
            IF decision = "hard" THEN 0
            ELSE IF ~scoped THEN 0
            ELSE IF key = lastKey THEN Max(maxAnchor, c.anchor)
            ELSE c.anchor
        /\ lastForward' = Forward(c)
        /\ execStreak' =
            IF (~exec \/ ~isRead) THEN 0
            ELSE IF progress THEN 1
            ELSE IF c.path = lastExecPath THEN execStreak + 1
            ELSE 1
        /\ lastExecPath' =
            IF (~exec \/ ~isRead) THEN lastExecPath
            ELSE c.path

Next == \E c \in Call : Present(c)

Spec == Init /\ [][Next]_vars

SamePathReadsBounded ==
    /\ (SoftLimit > 0) => (execStreak <= SoftLimit)
    /\ (HardLimit > 0) => (execStreak <= HardLimit)
ForwardPagesAllowed == lastForward => sink = "allow"
WritesNeverBlocked == (sinkTool = "write_file") => (sink = "allow")

====
