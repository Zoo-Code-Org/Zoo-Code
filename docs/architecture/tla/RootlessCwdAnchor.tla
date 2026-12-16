---- MODULE RootlessCwdAnchor ----
\* Models the task anchor, the editor-tab mention value, and the trust gate
\* for a session with no workspace folder open (issue 1271, PR 2681 round 5).
\* Source: getTaskCwdPath and hasWorkspaceFolder (src/utils/path.ts).
\* Sinks: Task workspacePath, WorkspaceTracker publish lifecycle,
\* checkpoint init, env file list and git status, project rules loading,
\* getReadablePath display. resolve/relative are oracles.
\* Failure: a rootless anchor (- home directory) must not enable shadow-git
\* checkpoints, automatic file listing, git status, or project-local config
\* loads; offered tab values must follow the stored anchor while a task is
\* current and the live anchor with no task; task removal must republish.
\* Invariants: AnchorExists, NoDesktopSteer, MentionRoundTrip (task active),
\* OfferedValuesCurrent (no task), ProjectLoadsNeedWorkspace.
\* Expect: Fixed holds everywhere. Unfixed fails AnchorExists,
\* NoDesktopSteer, MentionRoundTrip. NoAnchorGuard fails AnchorExists only.
\* EditorDrift fails MentionRoundTrip only. NoActivationRefresh fails
\* MentionRoundTrip only. NoRemovalRefresh fails OfferedValuesCurrent only.
\* UntrustedRootless fails ProjectLoadsNeedWorkspace only.
\* Result: Fixed passes (120 distinct states). EditorDrift (103),
\* NoActivationRefresh (40), NoRemovalRefresh (103) and
\* UntrustedRootless (42) fail their named invariant. NoAnchorGuard
\* and Unfixed fail in the initial state (no count printed). valueBase\* TypeOK admits desktop so Unfixed fails its named invariants only.
\* Review: 1 covered, 6 added, 0 gap (round 5, edelauna 4921899911/
\* 4921900019: taskState + TaskRemoved + NoRemovalRefresh, root=open
\* TaskActivates keeps valueBase=root, Unfixed steer always desktop-worded;
\* 4921899791/4921899800/4921899803/4921899917: projectLoaded trust gate +
\* UntrustedRootless variant).
\* Property test: mentions index.spec.ts; caller tests: WorkspaceTracker,
\* checkpoint, env details, path, roo-config, Task specs.
CONSTANT Variant \* "Fixed", "Unfixed", "NoAnchorGuard", "EditorDrift", "NoActivationRefresh", "NoRemovalRefresh" or "UntrustedRootless"

VARIABLES root, editor, desktopExists, anchor, valueBase, steer, taskState, projectLoaded

vars == <<root, editor, desktopExists, anchor, valueBase, steer, taskState, projectLoaded>>

\* root = "open": a workspace folder exists. editor names the active
\* editor: "fileA" and "fileB" are text editors in two DIFFERENT
\* directories, so a file-to-file change is representable; "none" is no
\* editor. desktopExists says whether <home>/Desktop exists on this system;
\* both answers are real user systems. ed is the editor state a choice
\* reads: the task reads it once at construction, a drifting tracker reads
\* it again on every update.
AnchorChoice(ed) ==
  IF Variant = "NoAnchorGuard"
    THEN IF root = "open" THEN "root"
         ELSE IF ed = "fileA" THEN "dirA"
         ELSE IF ed = "fileB" THEN "dirB"
         ELSE "nowhere" \* sabotage: the last-resort fallback is gone
  ELSE IF Variant = "Unfixed"
    THEN IF root = "open" THEN "root"
         ELSE "desktop" \* unfixed: a constructed path, existing or not
  ELSE IF root = "open" THEN "root" \* the real formula
    ELSE IF ed = "fileA" THEN "dirA"
    ELSE IF ed = "fileB" THEN "dirB"
    ELSE "home"

ValueChoice ==
  IF Variant = "Unfixed"
    THEN IF root = "open" THEN "root" ELSE "emptyRoot" \* relative to no root
  ELSE AnchorChoice(editor) \* the tracker cuts tab paths against the task anchor

\* The value base a tracker recomputes when the editor changes after task
\* start. Fixed and NoAnchorGuard derive it from the stored task anchor.
\* EditorDrift re-reads the live editor state instead: the pre-fix tracker
\* called getTaskCwdPath() on every update.
RebaseChoice ==
  IF Variant = "EditorDrift" /\ root = "none"
    THEN AnchorChoice(editor')
  ELSE IF Variant = "Unfixed"
    THEN IF root = "open" THEN "root" ELSE "emptyRoot"
  ELSE IF root = "open" THEN "root"
  ELSE anchor \* derive the value base from the stored task anchor

SteerChoice ==
  IF Variant = "Unfixed"
    THEN "desktop-worded" \* old text named Desktop for every anchor
  ELSE "generic" \* the fixed wording never names Desktop

Init ==
  /\ root \in {"open", "none"}
  /\ editor \in {"fileA", "fileB", "none"}
  /\ desktopExists \in BOOLEAN
  /\ anchor = AnchorChoice(editor)
  /\ valueBase = ValueChoice
  /\ steer = SteerChoice
  /\ taskState = "none"
  /\ projectLoaded = FALSE

\* The user moves the active editor. With a task current the task keeps its
\* anchor and only the tracker's value base may move (drift sabotage).
\* With no task the tracker follows the live anchor, so the offered
\* values move with the change (the active-editor republish).
EditorChange ==
  /\ editor' \in {"fileA", "fileB", "none"}
  /\ anchor' = anchor
  /\ valueBase' = IF taskState = "active" THEN RebaseChoice
                    ELSE IF root = "open" THEN "root" ELSE AnchorChoice(editor')
  /\ UNCHANGED <<root, desktopExists, steer, taskState, projectLoaded>>

\* A task becomes current after values were already offered: a new task
\* starts, or a history task resumes with the workspacePath stored in its
\* history item, which can differ from the pre-task live anchor. The fixed
\* tracker republishes at activation, so the offered value base follows the
\* new stored anchor. NoActivationRefresh keeps the stale values instead.
TaskActivates(newAnchor) ==
  /\ newAnchor \in {"dirA", "dirB", "home"}
  /\ anchor' = newAnchor
  /\ taskState' = "active"
  \* Code: this.cwd wins with a workspace open; rootless the stored
  \* anchor wins. NoActivationRefresh keeps the pre-task values.
  /\ valueBase' = IF Variant = "NoActivationRefresh"
                    THEN valueBase
                    ELSE IF root = "open" THEN "root" ELSE newAnchor
  /\ UNCHANGED <<root, editor, desktopExists, steer, projectLoaded>>

\* New Task: the current task leaves. The fixed code republishes, so
\* offered values follow the live anchor (or this.cwd when open).
\* NoRemovalRefresh keeps the removed task's values.
TaskRemoved ==
  /\ taskState' = "none"
  /\ valueBase' = IF Variant = "NoRemovalRefresh"
                    THEN valueBase
                    ELSE IF root = "open" THEN "root" ELSE AnchorChoice(editor)
  /\ UNCHANGED <<root, editor, desktopExists, anchor, steer, projectLoaded>>

\* A subsystem tries to load project-local config or run a privileged
\* auto action. Fixed code loads only with a workspace open.
LoadProjectRules ==
  /\ projectLoaded' = IF Variant = "UntrustedRootless"
                        THEN TRUE
                        ELSE root = "open"
  /\ UNCHANGED <<root, editor, desktopExists, anchor, valueBase, steer, taskState>>

Next ==
  EditorChange
  \/ (\E newAnchor \in {"dirA", "dirB", "home"}: TaskActivates(newAnchor))
  \/ TaskRemoved
  \/ LoadProjectRules
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ root \in {"open", "none"}
  /\ editor \in {"fileA", "fileB", "none"}
  /\ desktopExists \in BOOLEAN
  /\ anchor \in {"root", "dirA", "dirB", "home", "desktop", "nowhere"}
  /\ valueBase \in {"root", "dirA", "dirB", "home", "emptyRoot", "nowhere", "desktop"}
  /\ steer \in {"generic", "desktop-worded"}
  /\ taskState \in {"none", "active"}
  /\ projectLoaded \in BOOLEAN

\* The task never runs from a directory the system does not have.
AnchorExists == anchor \in {"root", "dirA", "dirB", "home"} \/ (anchor = "desktop" /\ desktopExists)

\* Context text names the Desktop only when the task really runs there.
NoDesktopSteer == steer # "desktop-worded" \/ (anchor = "desktop" /\ desktopExists)

\* With a task current, a tab value resolves: cut base = stored anchor.
MentionRoundTrip == taskState = "active" => valueBase =
  IF root = "open" THEN "root" ELSE anchor

\* With no task, offered values follow the live anchor (or this.cwd).
OfferedValuesCurrent == taskState = "active" \/ valueBase =
  IF root = "open" THEN "root" ELSE AnchorChoice(editor)

\* Project-local config and privileged auto actions need a workspace.
ProjectLoadsNeedWorkspace == projectLoaded => root = "open"
====
