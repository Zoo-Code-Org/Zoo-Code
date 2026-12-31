---- MODULE DelegationApprovalMC ----
\* Model-checking settings for DelegationApproval. check.sh runs every
\* DelegationApproval config against this module.
EXTENDS DelegationApproval

\* Sabotage 1: the ungated code. Subtasks alone approve any delegation.
UngatedDecision(sub, ovr, sw, cur, tgt) ==
    IF sub THEN "approve" ELSE "ask"

\* Sabotage 2: the #2919 coupling. A cross-mode delegation also needs the
\* mode-switch setting, which #3196 approves without it.
The2919RuleDecision(sub, ovr, sw, cur, tgt) ==
    IF tgt = NoSlug \/ tgt /= cur
        THEN IF sub /\ sw THEN "approve" ELSE "ask"
        ELSE IF sub THEN "approve" ELSE "ask"

\* Same-mode delegations must still work with the override off.
OverBlockingDecision(sub, ovr, sw, cur, tgt) ==
    IF sub /\ ovr THEN "approve" ELSE "ask"

\* Save falls back to the default even when the user enables the option.
DroppedSave(value) == "off"

\* The tool starts a child after any decision, including a pending ask.
EarlyLaunch(result) == TRUE

\* The previous Settings view hid the checkbox while Subtasks was off.
HiddenSetting(master, sub, ovr) ==
    [FixedPresentation(master, sub, ovr) EXCEPT !.findable = sub]

\* The menu shows automatic approval even when the master switch is off.
StatusWithoutMasterSwitch(master, sub, ovr) ==
    FixedPresentation(TRUE, sub, ovr)

====
