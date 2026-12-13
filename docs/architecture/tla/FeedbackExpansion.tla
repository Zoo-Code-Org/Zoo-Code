---- MODULE FeedbackExpansion ----
\* Models the deny-feedback expansion at the tool ask boundary in
\* presentAssistantMessage.ts. Source: the ask response noButtonClicked whose
\* text is user-typed feedback (Task.handleWebviewAskResponse). Sink:
\* formatResponse.toolDeniedWithFeedback pushed through pushToolResult.
\* Expansion: parseMentions, called by the expandFeedbackMentions helper.
\* Failure: a /slash command typed into the tool-call deny feedback box reaches
\* the model as a literal token in the denied tool result instead of being
\* expanded with the command body (issue 1047).
\* Invariant NoRawKnownCommand: a token the lookups resolve never appears
\* raw in the pushed tool result.
\* Invariant UnknownPreserved: a token no lookup resolves and that is not
\* the diagnostics mention is not dropped.
\* Invariant BodiesFollow: every resolved command token has a command body
\* block after the push.
\* Invariant SkillBodyFollow: every skill-only token has a skill body
\* block, so a sink that drops the skills manager fails (PR 2852 round 2).
\* Invariant DiagnosticsRespected: the @problems mention sends diagnostic
\* blocks only when the setting allows them, at most MaxDiag (PR 2852
\* round 2).
\* Invariant PushAfterLookup: the tool result is pushed only after the
\* lookup completed (PR 2852 round 2).
\* Known is an oracle for getCommand(cwd, name); SkillOnly is an oracle
\* for the skills manager lookup; "ref" is the "Command 'x' (see below
\* for command content)" replacement, modeled as one token. DiagTok
\* models the @problems mention: its blocks are diagnostics, not bodies.
\* Settings: Diagnostics is includeDiagnosticMessages, MaxDiag is
\* maxDiagnosticMessages. showRooIgnoredFiles has no modeled effect: the
\* input domain has no ignored-file tokens. ReadSettings models whether
\* the sink reads live settings ("Live") or hardcodes the old defaults
\* ("Ignored"). Order models the lookup gate: "Enforced" pushes only
\* after LookUpDone, "None" is the pre-fix shape.
\* Variants: base holds. Raw models the old code: no expansion pass, no
\* skills manager, settings ignored, push before any lookup. DropUnknown
\* is an over-eager expansion that eats non-command text. NoSkills drops
\* the skills manager. DiagOff turns diagnostics off while the sink
\* still ignores settings. EarlyPush removes the lookup gate.
\* Expected: Raw fails NoRawKnownCommand, BodiesFollow, PushAfterLookup.
\* DropUnknown fails UnknownPreserved. NoSkills fails SkillBodyFollow.
\* DiagOff fails DiagnosticsRespected. EarlyPush fails PushAfterLookup.
\* The base cfg holds.
\* Result, MaxLen 2: base holds in 81 states (7 invariants). Raw fails
\* NoRawKnownCommand first (31 states; BodiesFollow violated on the same
\* trace via an isolated cfg). DropUnknown fails UnknownPreserved
\* (60 states). NoSkills fails SkillBodyFollow (55). DiagOff fails
\* DiagnosticsRespected (65). EarlyPush fails PushAfterLookup (31).
\* Each sabotage violates exactly its named invariant first. Null result
\* beyond the modeled failures: TLC found no other counterexample.
\* Code evidence: the sink tests fail on the pre-fix presenter and pass
\* on the fixed one.
\* Config: MaxLen 2, 4 tokens. TLC runs in seconds; agent time not
\* measured.
\* Review: 0 covered, 4 added, 1 gap. Round 1: bodies follow the
\* expansion pass. Round 2: skill-only outcome, settings with defaults
\* and their reader, lookup before push (threads on L32, L33, L34; the
\* round-1 'covered' readings for settings and skills are superseded).
\* Gap: test-double fidelity lives outside the model.

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS MaxLen, Expand, DropUnknown, Skills, Diagnostics, MaxDiag,
           ReadSettings, Order

Tokens == {"/cmd", "/skl", "/nope", "@prob"}
Known == {"/cmd"}        \* commands getCommand resolves to a body
SkillOnly == {"/skl"}    \* tokens only the skills manager resolves
UnkTok == "/nope"        \* a slash token that no lookup resolves
DiagTok == {"@prob"}     \* the @problems mention: diagnostics, not bodies
Ref == "ref"             \* the "see below for command content" reference

VARIABLES fb, phase, looked, pushed
\* fb: tokens typed into the feedback box. phase: "ask" while the ask
\* waits, "expanding" after the deny, "done" after the push. looked: the
\* lookup completed. pushed: the tool result, kind "none" until pushed.

vars == <<fb, phase, looked, pushed>>

NoPush ==
    [kind |-> "none", txt |-> <<>>, bod |-> {}, skillbod |-> {}, diag |-> 0]

\* The tokens the two lookups resolve for the current sink.
Resolved == Known \cup (IF Skills = "On" THEN SkillOnly ELSE {})

Min2(m, n) == IF m < n THEN m ELSE n

TypeOK ==
    /\ fb \in Seq(Tokens)
    /\ phase \in {"ask", "expanding", "done"}
    /\ looked \in BOOLEAN
    /\ \/ pushed.kind = "none"
       \/ (/\ pushed.kind = "pushed"
           /\ pushed.txt \in Seq(Tokens \cup {Ref})
           /\ pushed.bod \subseteq Known
           /\ pushed.skillbod \subseteq SkillOnly
           /\ pushed.diag \in Nat)

Rng(s) == { s[i] : i \in 1..Len(s) }

\* Each resolved token becomes the reference; other tokens pass through.
Replaced(s) == [i \in 1..Len(s) |-> IF s[i] \in Resolved THEN Ref ELSE s[i]]

NonResolved == Tokens \ Resolved

\* The expansion pass the fix adds. Raw models the old code: no pass.
Expanded(s) == IF Expand = "On" THEN Replaced(s) ELSE s

\* The sabotage knob: Drop replaces every unresolved token, an over-eager
\* expansion that eats the user's own words.
Dropped(s) == [i \in 1..Len(s) |-> IF s[i] \in NonResolved THEN Ref ELSE s[i]]

Text(s) == IF DropUnknown = "Drop" THEN Dropped(Expanded(s)) ELSE Expanded(s)

\* Body blocks follow the expansion pass: only an expanded feedback
\* carries them. Raw pushes none.
Bodies(s) == IF Expand = "On" THEN (Rng(s) \cap Known) ELSE {}

\* Skill bodies follow only when the sink supplies the manager.
SkillBodies(s) ==
    IF Expand = "On" /\ Skills = "On" THEN (Rng(s) \cap SkillOnly) ELSE {}

\* Diagnostic blocks: the sink reads the live setting, or the old code
\* hardcodes diagnostics on. At most MaxDiag entries.
NDiag(s) == Cardinality(Rng(s) \cap DiagTok)
DiagBlocks(s) ==
    IF ReadSettings = "Live"
    THEN (IF Diagnostics = "On" THEN Min2(NDiag(s), MaxDiag) ELSE 0)
    ELSE Min2(NDiag(s), MaxDiag)

Pushed(s) ==
    [kind |-> "pushed", txt |-> Text(s), bod |-> Bodies(s),
     skillbod |-> SkillBodies(s), diag |-> DiagBlocks(s)]

Init ==
    /\ fb = <<>>
    /\ phase = "ask"
    /\ looked = FALSE
    /\ pushed = NoPush

\* The user types one more token into the box while the ask waits.
Type(t) ==
    /\ phase = "ask"
    /\ Len(fb) < MaxLen
    /\ fb' = fb \o <<t>>
    /\ UNCHANGED <<phase, looked, pushed>>

\* The user denies with the typed feedback; expansion starts.
Deny ==
    /\ phase = "ask"
    /\ fb # <<>>
    /\ phase' = "expanding"
    /\ looked' = FALSE
    /\ UNCHANGED <<fb, pushed>>

\* The parseMentions lookup over commands and skills completes.
LookUpDone ==
    /\ phase = "expanding"
    /\ looked' = TRUE
    /\ UNCHANGED <<fb, phase, pushed>>

\* The expansion ends and the tool result is pushed. Order = "None" is
\* the pre-fix shape: the push fires without a completed lookup.
Push ==
    /\ phase = "expanding"
    /\ (Order = "Enforced" => looked)
    /\ phase' = "done"
    /\ pushed' = Pushed(fb)
    /\ UNCHANGED <<fb, looked>>

Next == (\E t \in Tokens : Type(t)) \/ Deny \/ LookUpDone \/ Push

NoRawKnownCommand ==
    pushed.kind = "none" \/ \A t \in Rng(pushed.txt) : t \notin Resolved

UnknownPreserved ==
    pushed.kind = "none"
      \/ \A t \in Rng(fb) : (t \notin Resolved /\ t \notin DiagTok)
           => t \in Rng(pushed.txt)

BodiesFollow ==
    pushed.kind = "none" \/ pushed.bod = (Rng(fb) \cap Known)

SkillBodyFollow ==
    pushed.kind = "none" \/ pushed.skillbod = (Rng(fb) \cap SkillOnly)

DiagnosticsRespected ==
    pushed.kind = "none"
      \/ (/\ (Diagnostics = "Off" => pushed.diag = 0)
          /\ pushed.diag <= MaxDiag)

PushAfterLookup == pushed.kind = "none" \/ looked

Spec == Init /\ [][Next]_vars
====
