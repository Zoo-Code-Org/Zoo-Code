---- MODULE FollowupXml ----
\* Models the ask_followup_question case of NativeToolCallParser.parseCoreToolCall
\* (src/core/assistant-message/NativeToolCallParser.ts) and the params check in
\* AskFollowupQuestionTool.execute (src/core/tools/AskFollowupQuestionTool.ts).
\* Source: the tool-call arguments the model sends. Sink: the follow_up value and
\* the question text that the tool receives.
\* Failure: the model puts the follow_up data in legacy XML markup inside the
\* question text and sends no follow_up field. The tool then reports a missing
\* follow_up parameter and the task retries in a loop. Issue 1034.
\* Failure: after recovery, the question text shown to the user keeps XML
\* markup of the selected block or of the question, invoke, and parameter
\* wrapper tags. Markup inside a rejected payload stays on purpose.
\* Failure: a closing tag inside a JSON string of the payload truncates the
\* payload, so a recoverable tool call is rejected. Review thread 4658157957.
\* Failure: a dead opening tag of the wrapper form sits in the prose before
\* the real block. A search that stops at the first opening tag rejects a
\* recoverable tool call. Review thread 4658490181.
\* Failure: a rejected non-array payload holds a string-identical copy of the
\* selected block, and the removal takes the first identical copy instead of
\* the selected one. The shown question keeps the selected block and loses
\* the copy's payload text. Review thread 4801280585.
\* Failure: the cleanup strips legacy wrapper tags inside a rejected
\* non-array payload. That text must survive verbatim in the shown
\* question. Review thread 4848117269.
\* Invariants: NoMissingFollowUpWhenRecoverable and NoXmlInShownQuestion.
\* The JSON parser is an oracle (`parses`). Only the follow_up field and the
\* question text are modeled. The question field is always present.
\* Input rule (review thread 4658157957): `tin` = TRUE means the payload holds
\* a closing tag inside a JSON string. `parses` is about the full payload.
\* Input rule (review thread 4658490181): `dead` = TRUE means a dead opening
\* tag of the wrapper form precedes the real block in the question text.
\* Input rule (review thread 4801280585): `dup` = TRUE means a string-identical
\* copy of the selected block sits inside a rejected non-array payload that
\* precedes the selected block.
\* Input rule (review thread 4848117269): `ptag` = TRUE means the rejected
\* non-array payload carries legacy wrapper tags of the parameter form.
\* ShownPlain is the contract for the shown question: the selected block is
\* removed by position, the wrapper tags outside the rejected spans are
\* stripped, and the rejected spans survive verbatim.
\* Expect: Fixed holds in every state. NoRecover fails
\* NoMissingFollowUpWhenRecoverable with XML in the question, no follow_up
\* field, and a parseable JSON payload. NoStrip fails NoXmlInShownQuestion.
\* Expect: NaiveBoundary (the boundary stops at the first closing tag) fails
\* NoMissingFollowUpWhenRecoverable with tin = TRUE: the payload truncates
\* inside a JSON string and the tool call is rejected.
\* Expect: FirstOpenOnly (the search stops at the first opening tag) fails
\* NoMissingFollowUpWhenRecoverable with dead = TRUE: the literal tag yields
\* no payload and the real block is never tried.
\* Expect: FirstCopyRemoval (the removal takes the first identical copy) fails
\* NoXmlInShownQuestion with dup = TRUE: the copy inside the rejected payload
\* is removed and the selected block stays in the shown question.
\* Expect: StripRejected (the cleanup strips tags inside the rejected spans)
\* fails NoXmlInShownQuestion with ptag = TRUE: the rejected payload's text
\* is mangled in the shown question.
\* Result: Fixed holds in 192 states. NoRecover fails with
\* [fu |-> "absent", q |-> "xml", tin |-> FALSE, dead |-> FALSE, dup |-> FALSE,
\* ptag |-> FALSE] and parses = TRUE. NoStrip fails the same way.
\* NaiveBoundary fails with tin = TRUE and parses = TRUE. FirstOpenOnly fails
\* with [fu |-> "absent", q |-> "xml", tin |-> FALSE, dead |-> TRUE,
\* dup |-> FALSE, ptag |-> FALSE] and parses = TRUE. FirstCopyRemoval fails
\* with [fu |-> "absent", q |-> "xml", tin |-> FALSE, dead |-> FALSE,
\* dup |-> TRUE, ptag |-> FALSE] and parses = TRUE. StripRejected fails with
\* [fu |-> "absent", q |-> "xml", tin |-> FALSE, dead |-> FALSE, dup |-> TRUE,
\* ptag |-> TRUE] and parses = TRUE.
\* Replay: the NoRecover state is the payload from issue 1034. The unit test
\* on the unfixed parser shows it: the tool call is rejected as invalid.
\* Replay: the NaiveBoundary state is the quoted-tag payload from review
\* thread 4658157957. The round-1 unit tests show it on the unfixed parser.
\* Replay: the FirstOpenOnly state is the prose-tag question from review
\* thread 4658490181. The round-2 regression tests show it on the unfixed
\* parser (four null rejects).
\* Replay: the FirstCopyRemoval state is the duplicated-block question from
\* review thread 4801280585. The round-3 regression and property tests show
\* it on the unfixed parser (two failed assertions).
\* Replay: the StripRejected state is the parameter-form question from review
\* thread 4848117269. The round-4 regression and property tests show it on
\* the unfixed parser (received {"a":"[]"}).
\* Not modeled: the question field missing, the streaming partial path, the
\* apply_diff path named in the issue comments, and the payload content
\* beyond the parses oracle.
\* Not modeled (review thread 4848586559): the JSON.parse attempt cost of
\* the closing-tag scan. The model expresses parse outcomes, not attempt
\* cost, so the finding is a gap: the parse-attempt count regression test
\* on the real parser pins it, with a wall-clock guard as a secondary net.
\* Cost: TLC runs in under 1 second. Agent time is not measured.
\* Review: 0 covered, 0 added, 0 gap at first version. Round 1 (PR 2651,
\* thread 4658157957): 1 added, 0 covered, 0 gap. The added input rule `tin`
\* and the NaiveBoundary sabotage mode express the quoted-tag failure. The
\* invariant already covered the abstract state; the model could not
\* reproduce the quoted-tag divergence before the input rule was added.
\* Round 2 (PR 2651, thread 4658490181): 1 added, 0 covered, 0 gap. The
\* added input rule `dead` and the FirstOpenOnly sabotage mode express the
\* dead-open failure. The invariant already covered the abstract state; the
\* model could not reproduce the dead-open divergence before the input rule
\* was added.
\* Round 3 (PR 2651, thread 4801280585): 1 added, 0 covered, 0 gap. The added
\* input rule `dup` and the FirstCopyRemoval sabotage mode express the
\* wrong-copy failure. The invariant already covered the abstract state; the
\* model could not reproduce the wrong-copy divergence before the input rule
\* was added.
\* Round 4 (PR 2651, thread 4848117269): 1 added, 0 covered, 0 gap. The added
\* input rule `ptag` and the StripRejected sabotage mode turn the round-3
\* scope note (rejected spans survive verbatim) into a checked constraint.
\* The cleanup had violated that note on the parameter form.
\* Round 5 (PR 2651, thread 4848586559): 0 added, 0 covered, 1 gap. The
\* finding is the parse-attempt cost of malformed markup. Cost is outside
\* the outcome-level model, so the gap stands; the code bounds failed
\* attempts to at most one per opening and the parse-attempt count
\* regression test pins it.
\* Round 6 (PR 2651, thread 4849232201): 0 added, 0 covered, 3 gap. Finding
\* one: the round-5 claim overstated its test. The cited dead openings
\* never reach JSON.parse, so the failure-path break was unpinned. The new
\* parse-count test for a valid opening with trailing content and a second
\* closing tag pins the break: a retry at the next candidate fails it.
\* Finding two: the completion walk rescanned the remaining tail for each
\* unmatched opening, a quadratic loop count. The code now proves a dead
\* opening whose payload adds no raw closers before the bound in constant
\* work, with raw closer prefix counts; the repeated-openings test pins
\* that bound with a wall-clock net, and removing the count guard fails
\* it. Third gap: a payload with raw closers ahead, for example an
\* in-string "]", still scans until its depth outruns the closers or the
\* bound, so a crafted repeated shape can stay quadratic. The walk outcome
\* is unchanged there; only the scan cost stands as a gap. Both costs sit
\* outside the outcome-level model.
\* Round 7 (PR 2651, thread 4850454150): 0 added, 1 covered, 1 gap. The
\* finding repeats the round-6 third gap with a concrete input that keeps
\* ~416 million walk iterations alive: raw closers ahead stop the closer
\* count from proving any opening dead, so every opening rescanned the
\* shared tail. Covered: recovery of the later valid block after the dead
\* openings is the existing NoMissingFollowUpWhenRecoverable outcome, and
\* the new regression test pins it on the fixed parser. Gap: the scan
\* cost itself stays outside the outcome-level model, the same reason as
\* rounds 5 and 6. The code now answers each opening's bracket
\* completion from one precomputed depth pass, skips provably dead parse
\* attempts with a whitespace-only gap check, and bounds the walks that
\* must re-read a skipped string region with an iteration budget; the
\* round-7 regression tests pin all three on the real parser. The budget
\* is shared by every fallback walk, so a crafted quote-shadowed run
\* that drains it drops a later in-string block; the drop is the
\* documented cost bound and a regression test pins it.

CONSTANT Variant                  \* "Fixed", "NoRecover", "NoStrip", "NaiveBoundary", "FirstOpenOnly", "FirstCopyRemoval", "StripRejected"

VARIABLE in, parses

\* "absent" = no follow_up field. "null" = an explicit null.
\* "array" = a valid array. "plain" = question text without XML markup.
\* "xml" = question text with a <follow_up> block (issue 1034 form).
\* tin = TRUE: the payload holds a closing tag inside a JSON string.
\* dead = TRUE: a dead opening tag precedes the real block.
\* dup = TRUE: a string-identical copy of the selected block sits inside a
\* rejected non-array payload before the selected block.
\* ptag = TRUE: the rejected non-array payload carries legacy wrapper tags
\* of the parameter form.
Inputs == [fu : {"absent", "null", "array"}, q : {"plain", "xml"}, tin : BOOLEAN, dead : BOOLEAN, dup : BOOLEAN, ptag : BOOLEAN]

\* Oracle: the full text inside the XML tags parses to a JSON array.
XmlGood == in.q = "xml" /\ parses

\* Fixed, NoStrip, FirstCopyRemoval, and StripRejected read the boundary
\* outside JSON strings and try later opening tags past a dead open.
\* NaiveBoundary stops at the first closing tag, so a quoted tag ends the
\* recovery. FirstOpenOnly stops at the first opening tag, so a dead open
\* ends the recovery.
Recover ==
    Variant \in {"Fixed", "NoStrip", "FirstCopyRemoval", "StripRejected"}
    \/ (Variant = "NaiveBoundary" /\ in.tin = FALSE)
    \/ (Variant = "FirstOpenOnly" /\ in.dead = FALSE)

\* The parser recovers only when the field is missing and the payload parses.
Recovered == Recover /\ XmlGood /\ in.fu \in {"absent", "null"}

\* The follow_up value that the tool receives.
ToolFuPresent == in.fu = "array" \/ Recovered

\* StripsXml: the variant removes wrapper markup from the shown question.
StripsXml == Variant \in {"Fixed", "FirstCopyRemoval", "StripRejected"}

\* SelectedRemoved: the removal takes the selected block by position. Only
\* FirstCopyRemoval with a duplicated copy diverges from that.
SelectedRemoved == Variant # "FirstCopyRemoval" \/ in.dup = FALSE

\* KeepsRejectedMarkup: the cleanup leaves the rejected spans verbatim. Only
\* StripRejected with wrapper tags inside the rejected payload diverges.
KeepsRejectedMarkup == Variant # "StripRejected" \/ in.ptag = FALSE

\* The question text that the tool shows. NoXmlInShownQuestion covers the
\* selected block and the question, invoke, and parameter wrapper tags. A
\* copy inside a rejected non-array payload stays in the shown question on
\* purpose, like a dead opening tag.
ShownPlain == Recovered /\ StripsXml /\ SelectedRemoved /\ KeepsRejectedMarkup

TypeOK == in \in Inputs /\ parses \in BOOLEAN

Init == in \in Inputs /\ parses \in BOOLEAN
Next == UNCHANGED <<in, parses>>
Spec == Init /\ [][Next]_<<in, parses>>

\* Safety: a recoverable payload never reaches the tool without follow_up.
NoMissingFollowUpWhenRecoverable ==
    (XmlGood /\ in.fu \in {"absent", "null"}) => ToolFuPresent

\* Safety: a recovered question never shows XML markup to the user.
NoXmlInShownQuestion == Recovered => ShownPlain

====
