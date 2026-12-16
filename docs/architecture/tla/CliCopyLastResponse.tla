---- MODULE CliCopyLastResponse ----
\* Models the CLI TUI copy-last-response interaction.
\* Code: useGlobalInput in apps/cli/src/ui/hooks/useGlobalInput.ts matches the
\* ctrl-o entry of GLOBAL_INPUT_SEQUENCES (apps/cli/src/lib/utils/input.ts) and
\* calls copyLastAssistantResponse (apps/cli/src/ui/utils/messages.ts); that
\* captures the last assistant text with getLastAssistantText, writes it through
\* copyTextToClipboard (apps/cli/src/lib/utils/clipboard.ts) and reports through
\* the toast queue (useToastStore.addToast in apps/cli/src/ui/hooks/useToast.ts).
\* Source: the Ctrl+O activation. Sink: the clipboard value and the feedback
\* flag of each activation.
\* Failure: an activation settles with no feedback toast; a toast shows before
\* its write settles; or the clipboard holds a text that is not the true last
\* response as of the press of the most recent successful activation.
\* Invariant ActivationInforms: every settled activation has emitted its toast.
\* Invariant FeedbackAfterSettle: no activation is informed before it settles.
\* Invariant ClipboardHoldsTrueLast: a written clipboard holds TrueLast of the
\* transcript as it was at the press of the most recent successful activation.
\* Two activations can overlap (a second press during a pending write) and the
\* transcript can grow between them, so the two captures can differ.
\* Run each config on CliCopyLastResponseMC.tla. The MC module holds the
\* sabotage operators (FirstSel, SilentResolve, ToastAtPress, RaceResolve).
\* Expected before the run: the base config passes; WrongSource fails
\* ClipboardHoldsTrueLast; Silent fails ActivationInforms; EarlyToast fails
\* FeedbackAfterSettle; Race fails ClipboardHoldsTrueLast.
\* Result: base passed in 11864 distinct states at completion (check.sh prints
\* the first progress line, which is lower). WrongSource violated
\* ClipboardHoldsTrueLast (1815-state search). Silent violated
\* ActivationInforms (1644-state search). EarlyToast violated
\* FeedbackAfterSettle (821-state search). Race violated
\* ClipboardHoldsTrueLast (11569-state search) on the trace: press,
\* grow, press, the second write settles, then the first. No false alarms.
\* Findings: Race is the round-1 code (PR #2851 head ed983ec9f). Independent
\* writes settle in any order, so an older capture can overwrite a newer one.
\* The fix queues activations in press order (useGlobalInput), which
\* OrderedResolve models. ToastAtPress is the test gap of threads 4806581588
\* and 4806581576: a toast before the write settles.
\* Not modeled: toast expiry and queue order. One flag per activation models
\* feedback; counts were tried first and cut for state explosion.
\* Not modeled: transcript growth after the last press. Each capture is a
\* snapshot at its press. Growth between two presses is modeled (Grow).
\* Whitespace-only assistant content is modeled as the empty text "".
\* Cost: 11864 distinct states (base cfg), under 2 minutes for all five cfgs.
\* Review ratchet (PR #2851 round 1): 0 covered, 3 added, 1 gap.
\* Added: FeedbackAfterSettle + EarlyToast (threads 4806581588, 4806581576).
\* Added: overlapping activations, Grow, OrderedResolve + Race (thread
\* 4806581603).
\* Gap: the followup, TODO and picker views do not render the toast row
\* (thread 4806581567). That is a property of the render tree, not of this
\* interleaving. App.test.tsx pins it.
\* Review ratchet (PR #2851 round 2): 0 covered, 1 added, 2 gap.
\* Added: Resolve settles the oldest pending activation, so every queued
\* write settles (thread PRRT_kwDOSK-bwM7AEJFG). The old Resolve died with
\* acts[1], so the base model could not check a second queued write.
\* Gap: the unmount-hygiene and countdown-mock findings (App.test.tsx,
\* threads PRRT_kwDOSK-bwM7AEJE- and PRRT_kwDOSK-bwM7AEJE7) are test-scope;
\* the specs model product behavior. The countdown fix got its own spec
\* (CliFollowupCountdown).

EXTENDS Naturals, Sequences

\* Message records with role and a text where "" models empty content.
\* Two distinct texts make first and last copyable differ on some transcripts.
Message == [role: {"assistant", "user", "tool"}, text: {"", "t1", "t2"}]

RECURSIVE MsgsUpTo(_)
MsgsUpTo(n) ==
    IF n = 0 THEN {<<>>}
    ELSE MsgsUpTo(n - 1) \union
        { Append(s, m) : s \in MsgsUpTo(n - 1), m \in Message }

Copyable(msg) == msg.role = "assistant" /\ msg.text /= ""

MaxOf(S) == CHOOSE i \in S : \A j \in S : j <= i

TrueLast(m) ==
    LET S == { i \in 1..Len(m) : Copyable(m[i]) } IN
    IF S = {} THEN "none" ELSE m[MaxOf(S)].text

\* The sink's selection hook: which text one activation captures.
\* Fixed: the last copyable assistant text. Sabotage: the first.
Sel(m) == TrueLast(m)

\* One activation, from its press to its settlement.
\* captured: the text the press captured (Sel). truth: TrueLast at the press.
\* outcome: "pending" until the write settles; "ok" wrote the clipboard.
\* informed: the feedback toast of this activation has been emitted.
Text == {"t1", "t2", "none"}
Outcome == {"pending", "ok", "fail", "none"}
Activation == [captured: Text, truth: Text, outcome: Outcome, informed: BOOLEAN]

RECURSIVE ActsUpTo(_)
ActsUpTo(n) ==
    IF n = 0 THEN {<<>>}
    ELSE ActsUpTo(n - 1) \union
        { Append(s, a) : s \in ActsUpTo(n - 1), a \in Activation }

MaxActivations == 2

\* "none" has nothing to write; every other capture succeeds or fails.
OutcomeOf(a) == IF a.captured = "none" THEN {"none"} ELSE {"ok", "fail"}

VARIABLES msgs, acts, clipboard, clipWritten

Init ==
    /\ msgs \in MsgsUpTo(3)
    /\ acts = <<>>
    /\ clipboard = ""
    /\ clipWritten = FALSE

\* The user presses Ctrl+O at any time, also during a pending write.
\* The press captures the text now and appends one activation.
Press(toast) ==
    /\ Len(acts) < MaxActivations
    /\ acts' = Append(acts,
        [captured |-> Sel(msgs), truth |-> TrueLast(msgs),
         outcome |-> "pending", informed |-> toast])
    /\ UNCHANGED << msgs, clipboard, clipWritten >>

Activate == Press(FALSE)

\* The transcript grows (a message arrives), also during a pending write.
Grow ==
    /\ Len(msgs) < 3
    /\ msgs' \in { Append(msgs, m) : m \in Message }
    /\ UNCHANGED << acts, clipboard, clipWritten >>

\* The activation at index k settles with outcome o and its toast flag.
\* "ok" writes the captured text; "fail" and "none" leave the clipboard alone.
Settle(k, o, toast) ==
    /\ k \in 1..Len(acts)
    /\ acts[k].outcome = "pending"
    /\ o \in OutcomeOf(acts[k])
    /\ acts' = [acts EXCEPT ![k].outcome = o, ![k].informed = toast]
    /\ UNCHANGED << msgs >>
    /\ IF o = "ok"
       THEN clipboard' = acts[k].captured /\ clipWritten' = TRUE
       ELSE UNCHANGED << clipboard, clipWritten >>

\* Fixed: activations settle in press order, so the newest capture is the
\* last write to reach the clipboard. Resolve settles the oldest pending
\* activation, so every queued write settles and the press order holds for
\* activations after the first (PR #2851 round 2).
Resolve ==
    \E k \in 1..Len(acts) :
        /\ acts[k].outcome = "pending"
        /\ \A j \in 1..(k - 1) : acts[j].outcome /= "pending"
        /\ \E o \in OutcomeOf(acts[k]) : Settle(k, o, TRUE)

Next == Activate \/ Grow \/ Resolve

Spec == Init /\ [][Next]_<<msgs, acts, clipboard, clipWritten>>

TypeOK ==
    /\ msgs \in MsgsUpTo(3)
    /\ acts \in ActsUpTo(MaxActivations)
    /\ clipboard \in {"", "t1", "t2"}
    /\ clipWritten \in BOOLEAN

\* Every settled activation has emitted its feedback toast.
ActivationInforms ==
    \A i \in 1..Len(acts) : acts[i].outcome = "pending" \/ acts[i].informed

\* No activation is informed before its write settles.
FeedbackAfterSettle ==
    \A i \in 1..Len(acts) : acts[i].informed => acts[i].outcome /= "pending"

\* The activations whose write reached the clipboard.
OkIdx == { i \in 1..Len(acts) : acts[i].outcome = "ok" }

\* The clipboard holds the true last text as of the press of the most recent
\* successful activation. An unwritten clipboard stays empty.
ClipboardHoldsTrueLast ==
    IF OkIdx = {} THEN ~clipWritten
    ELSE clipWritten /\ clipboard = acts[MaxOf(OkIdx)].truth

====
