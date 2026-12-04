---- MODULE CliCopyLastResponse ----
\* Models the CLI TUI copy-last-response interaction.
\* Code: useGlobalInput in apps/cli/src/ui/hooks/useGlobalInput.ts matches the
\* ctrl-o entry of GLOBAL_INPUT_SEQUENCES (apps/cli/src/lib/utils/input.ts) and
\* calls copyLastAssistantResponse (apps/cli/src/ui/utils/messages.ts); that
\* captures the last assistant text with getLastAssistantText, writes it through
\* copyTextToClipboard (apps/cli/src/lib/utils/clipboard.ts) and reports through
\* the toast queue (useToastStore.addToast in apps/cli/src/ui/hooks/useToast.ts).
\* Source: the Ctrl+O activation. Sink: the clipboard value and the feedback
\* flag.
\* Failure: an activation ends with no feedback toast while the clipboard does
\* not hold the captured response, or the clipboard comes to hold text that is
\* not the last assistant response of the transcript.
\* Invariant ActivationInforms: no idle state follows an activation that has
\* not been answered by exactly one feedback toast (success, failure, or info).
\* Invariant ClipboardHoldsTrueLast: a written clipboard holds the true last
\* assistant text (TrueLast), never another message's text.
\* Run each config on CliCopyLastResponseMC.tla. The MC module holds the
\* sabotage operators (FirstSel, SilentResolve).
\* Expected before the run: the base config passes; WrongSource fails
\* ClipboardHoldsTrueLast on transcripts whose first copyable text differs from
\* the last; Silent fails ActivationInforms one step after an activation.
\* Result: base passed in 2900 distinct states. WrongSource violated
\* ClipboardHoldsTrueLast (1669-state search). Silent violated ActivationInforms
\* (1641-state search). No false alarms on the base spec.
\* Not modeled: transcript growth during the write (the code captures the text
\* before the write, so the capture is a constant here).
\* Not modeled: toast expiry and queue order. One flag models feedback; counts
\* were tried first and cut for state explosion (unbounded chains).
\* Whitespace-only assistant content is modeled as the empty text "".
\* Cost: 2900 distinct states (base cfg), under 1 minute.
\* Review ratchet: 0 covered, 0 added, 0 gap (first version).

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

VARIABLES msgs, phase, pendingText, clipboard, clipWritten, informed

Init ==
    /\ msgs \in MsgsUpTo(3)
    /\ phase = "idle"
    /\ pendingText = "none"
    /\ clipboard = ""
    /\ clipWritten = FALSE
    /\ informed = TRUE

\* One activation. The user presses Ctrl+O at any time.
Activate ==
    /\ phase = "idle"
    /\ phase' = "resolving"
    /\ pendingText' = Sel(msgs)
    /\ informed' = FALSE
    /\ UNCHANGED << msgs, clipboard, clipWritten >>

\* The write succeeded: the captured text reached the clipboard.
Copied ==
    /\ phase = "resolving"
    /\ pendingText /= "none"
    /\ phase' = "idle"
    /\ clipboard' = pendingText
    /\ clipWritten' = TRUE
    /\ informed' = TRUE
    /\ UNCHANGED << msgs, pendingText >>

\* The write failed: a visible failure toast, clipboard untouched.
CopyFailed ==
    /\ phase = "resolving"
    /\ pendingText /= "none"
    /\ phase' = "idle"
    /\ informed' = TRUE
    /\ UNCHANGED << msgs, pendingText, clipboard, clipWritten >>

\* Nothing to copy: a visible info toast, clipboard untouched.
NoResponse ==
    /\ phase = "resolving"
    /\ pendingText = "none"
    /\ phase' = "idle"
    /\ informed' = TRUE
    /\ UNCHANGED << msgs, pendingText, clipboard, clipWritten >>

Resolve == Copied \/ CopyFailed \/ NoResponse

Next == Activate \/ Resolve

Spec == Init /\ [][Next]_<<msgs, phase, pendingText, clipboard, clipWritten, informed>>

TypeOK ==
    /\ msgs \in MsgsUpTo(3)
    /\ phase \in {"idle", "resolving"}
    /\ pendingText \in {"t1", "t2", "none"}
    /\ clipboard \in {"", "t1", "t2"}
    /\ clipWritten \in BOOLEAN
    /\ informed \in BOOLEAN

\* No activation ends without its feedback toast.
ActivationInforms == phase = "idle" => informed

\* A written clipboard holds the true last assistant text of the transcript.
ClipboardHoldsTrueLast == ~clipWritten \/ clipboard = TrueLast(msgs)

====
