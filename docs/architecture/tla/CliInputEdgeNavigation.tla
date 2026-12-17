---- MODULE CliInputEdgeNavigation ----
(* Models the arrow-key dispatch in MultilineTextInput
   (apps/cli/src/ui/components/MultilineTextInput.tsx, the useInput handler) and
   the history recall it triggers through useInputHistory
   (apps/cli/src/ui/hooks/useInputHistory.ts), wired in AutocompleteInput as
   onUpAtFirstLine and onDownAtLastLine.
   Source: the key.upArrow and key.downArrow branches with the key.meta flag
   that Ink sets for Alt and Option.
   Sink: navigateUp and navigateDown, which swap the edited draft for a history
   entry in the input.
   Failure: arrow keys at the input's line edges switch to prompt history
   instead of moving the cursor within the edited text, so the in-progress
   edit is replaced on screen.
   Invariants:
     PlainEdgeArrowNeverSwapsToHistory - a plain arrow (no Alt or Option) at
       the first or last line never swaps the draft out of the view.
     InteriorArrowNeverSwapsToHistory - an arrow inside the text moves the
       cursor and never swaps the draft out of the view.
   Model: a two-line draft puts both edges and both interior moves in the
   domain. The view is the draft or one history entry. swapVia records what
   the last dispatch did, so each invariant is one state predicate.
   Sabotage cfgs (check.sh runs them on CliInputEdgeNavigationMC.tla):
     NoModifier - Dispatch <- DispatchUnfixed, the unfixed code: an edge
       arrow recalls history without a modifier. Must fail
       PlainEdgeArrowNeverSwapsToHistory only.
     EdgeEverywhere - Dispatch <- DispatchEdgeEverywhere: the dispatch
       ignores the cursor line, so arrows inside the text recall history.
       Must fail InteriorArrowNeverSwapsToHistory. It also breaks
       PlainEdgeArrowNeverSwapsToHistory, which this cfg does not check.
     ModifiedInterior - Dispatch <- DispatchModifiedInterior: a dispatch
       regression recalls history only for a modified interior arrow
       (PR 2847 round 1, thread on line 81). Must fail
       InteriorArrowNeverSwapsToHistory and nothing else.
   Expected before the run: the base cfg passes in a few dozen states; each
   sabotage cfg fails its named invariant on the first plain interior or
   edge arrow of the trace.
   Result: the base cfg passes in 6 distinct states. NoModifier fails with
   "Invariant PlainEdgeArrowNeverSwapsToHistory is violated." EdgeEverywhere
   fails with "Invariant InteriorArrowNeverSwapsToHistory is violated."
   ModifiedInterior fails with "Invariant InteriorArrowNeverSwapsToHistory
   is violated." under the interior-first RecallKind; the old
   modifier-first RecallKind passed this cfg, which was the review gap.
   Cost: each cfg under 5 seconds of TLC time.
   Findings: the sabotage with the unfixed dispatch is the model-level
   reproduction of issue 2824. No other defects found in this dispatch.
   Not modeled: left and right arrows (the fix does not change their
   dispatch), an empty history (the callbacks no-op there), the draft text
   restore (the unit tests pin it), and the autocomplete picker (its Up and
   Down keys are handled outside this component).
   Review: 0 covered, 1 added, 0 gap. Added: RecallKind classifies interior
   arrows before the modifier, and the ModifiedInterior sabotage pins the
   modified-interior recall regression (PR 2847 round 1, thread on
   CliInputEdgeNavigation.tla line 81).
*)

EXTENDS Naturals

CONSTANTS
  Dispatch(_, _, _)  \* arrow, cursorLine, hasMeta -> "recall" | "move" | "stay"

VARIABLES
  cursorLine,  \* the cursor line in the draft; 0 is the first line
  view,        \* what the input shows: the draft or the history entry
  swapVia      \* the route the last dispatched key took, or "none"

Keys == [arrow: {"up", "down"}, meta: BOOLEAN]
SwapKinds == {"none", "modifier", "plain-edge", "interior"}
LastLine == 1  \* a two-line draft has lines 0 and 1

IsEdge(arw, ln) == IF arw = "up" THEN ln = 0 ELSE ln = LastLine

\* The fixed rule: interior arrows move the cursor, an edge arrow recalls
\* history only with the Alt or Option modifier, a plain edge arrow stays.
DispatchRule(arw, ln, hasMeta) ==
    IF ~IsEdge(arw, ln) THEN "move"
    ELSE IF hasMeta THEN "recall"
    ELSE "stay"

Init ==
    /\ cursorLine \in {0, LastLine}
    /\ view = "draft"
    /\ swapVia = "none"

\* navigateUp and navigateDown with one history entry.
RecallView(arw) ==
    CASE arw = "up" -> "history"
    [] view = "history" -> "draft"
    [] OTHER -> view

\* Classify the interior case first. A modified interior arrow that recalls
\* history must count as "interior", not hide behind "modifier".
RecallKind(k) ==
    IF ~IsEdge(k.arrow, cursorLine) THEN "interior"
    ELSE IF k.meta THEN "modifier"
    ELSE "plain-edge"

Move(arw, ln) == IF arw = "up" THEN ln - 1 ELSE ln + 1

Next ==
    \E k \in Keys :
        /\ view' = IF Dispatch(k.arrow, cursorLine, k.meta) = "recall" THEN RecallView(k.arrow) ELSE view
        /\ cursorLine' = IF Dispatch(k.arrow, cursorLine, k.meta) = "move" THEN Move(k.arrow, cursorLine) ELSE cursorLine
        /\ swapVia' = IF Dispatch(k.arrow, cursorLine, k.meta) = "recall" THEN RecallKind(k) ELSE "none"

Spec == Init /\ [][Next]_<<cursorLine, view, swapVia>>

TypeOK ==
    /\ cursorLine \in 0..LastLine
    /\ view \in {"draft", "history"}
    /\ swapVia \in SwapKinds

\* Safety Rule 1: a plain arrow at the first or last line never swaps the
\* draft for history.
PlainEdgeArrowNeverSwapsToHistory == swapVia /= "plain-edge"

\* Safety Rule 2: an arrow inside the text never swaps; it moves the cursor.
\* RecallKind labels interior arrows first, so a modified interior arrow that
\* recalls history breaks this rule too.
InteriorArrowNeverSwapsToHistory == swapVia /= "interior"

====
