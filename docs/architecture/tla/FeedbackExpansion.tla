---- MODULE FeedbackExpansion ----
\* Models the deny-feedback expansion at the tool ask boundary in
\* presentAssistantMessage.ts. Source: the ask response noButtonClicked whose
\* text is user-typed feedback (Task.handleWebviewAskResponse). Sink:
\* formatResponse.toolDeniedWithFeedback pushed through pushToolResult.
\* Expansion: parseMentions, called by the new expandFeedbackMentions helper.
\* Failure: a /slash command typed into the tool-call deny feedback box reaches
\* the model as a literal token in the denied tool result instead of being
\* expanded with the command body (issue 1047).
\* Invariant NoRawKnownCommand: a command the user typed never appears raw in
\* the pushed tool result.
\* Invariant UnknownPreserved: text that is not a known command is not dropped.
\* Invariant BodiesFollow: every known command in the feedback has a body block.
\* Known is an oracle for getCommand(cwd, name); "ref" is the
\* "Command 'x' (see below for command content)" replacement, modeled as one
\* token. The say (user_feedback, raw in the UI) is not modeled.
\* Variants: Raw is the old code (no expansion pass). DropUnknown is an
\* over-eager expansion that eats non-command text.
\* Expected before the run: Raw fails NoRawKnownCommand and BodiesFollow.
\* DropUnknown fails UnknownPreserved. The base cfg holds.
\* Bodies follow the expansion pass: only an expanded feedback carries
\* body blocks, so Raw pushes none (PR 2852 round 1, thread on L71).
\* Result, MaxLen 2: base holds in 25 states. Raw fails NoRawKnownCommand
\* (12 states, the issue 1047 trace) and BodiesFollow (violated on the
\* same trace; 12 states generated). DropUnknown fails UnknownPreserved
\* (8 states). Each variant violates its named invariant first. Null
\* result beyond the modeled failure: TLC found no other counterexample.
\* Code evidence: the sink tests fail on the pre-fix presenter and pass
\* on the fixed one.
\* Config: MaxLen 2, 3 tokens. TLC runs in seconds; agent time not measured.
\* Review: 3 covered, 1 added, 1 gap (PR 2852 round 1). Added: bodies
\* follow the expansion pass. Covered: skill tokens, the settings
\* pass-through and the pending lookup do not move the modeled ordering;
\* expansion stays inside Deny. Gap: test-double fidelity lives outside
\* the model.

EXTENDS Naturals, Sequences

CONSTANTS MaxLen, Expand, DropUnknown

Tokens == {"/cmd", "/nope", "a"}
Known == {"/cmd"}      \* commands getCommand resolves to a body
UnkTok == "/nope"      \* a slash token that is not a known command
Ref == "ref"           \* the "see below for command content" reference

VARIABLES fb, pend, pushed
\* fb: tokens typed into the feedback box. pend: the ask still waits.
\* pushed: the tool result the model receives, kind "none" until the deny lands.

vars == <<fb, pend, pushed>>

NoPush == [kind |-> "none", txt |-> <<>>, bod |-> {}]

TypeOK ==
    /\ fb \in Seq(Tokens)
    /\ pend \in BOOLEAN
    /\ \/ pushed.kind = "none"
       \/ (/\ pushed.kind = "pushed"
           /\ pushed.txt \in Seq(Tokens \cup {Ref})
           /\ pushed.bod \subseteq Known)

Rng(s) == { s[i] : i \in 1..Len(s) }

\* Each known token becomes the reference; other tokens pass through.
ReplaceSeq(s) == [i \in 1..Len(s) |-> IF s[i] \in Known THEN Ref ELSE s[i]]

NonKnownToks == Tokens \ Known

\* The expansion pass the fix adds. Raw models the old code: no pass.
Expanded(s) == IF Expand = "On" THEN ReplaceSeq(s) ELSE s

\* The sabotage knob: Drop removes every token that is not a reference,
\* an over-eager expansion that eats the user's own words.
Dropped(s) == [i \in 1..Len(s) |-> IF s[i] \in NonKnownToks THEN Ref ELSE s[i]]

Text(s) == IF DropUnknown = "Drop" THEN Dropped(Expanded(s)) ELSE Expanded(s)

\* Body blocks follow the expansion pass: only an expanded feedback
\* carries them. Raw pushes no body.
Bodies(s) == IF Expand = "On" THEN (Rng(s) \cap Known) ELSE {}

Pushed(s) == [kind |-> "pushed", txt |-> Text(s), bod |-> Bodies(s)]

Init ==
    /\ fb = <<>>
    /\ pend = TRUE
    /\ pushed = NoPush

\* The user types one more token into the box while the ask waits.
Type(t) ==
    /\ pend
    /\ Len(fb) < MaxLen
    /\ fb' = fb \o <<t>>
    /\ UNCHANGED <<pend, pushed>>

\* The user denies with the typed feedback; the tool result is pushed.
Deny ==
    /\ pend
    /\ fb # <<>>
    /\ pend' = FALSE
    /\ pushed' = Pushed(fb)
    /\ UNCHANGED <<fb>>

Next == (\E t \in Tokens : Type(t)) \/ Deny

NoRawKnownCommand ==
    pushed.kind = "none" \/ \A t \in Rng(pushed.txt) : t \notin Known

UnknownPreserved ==
    pushed.kind = "none" \/ \A t \in Rng(fb) : t \notin Known => t \in Rng(pushed.txt)

BodiesFollow ==
    pushed.kind = "none" \/ pushed.bod = (Rng(fb) \cap Known)

Spec == Init /\ [][Next]_vars

====
