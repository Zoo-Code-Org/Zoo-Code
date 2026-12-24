---- MODULE ShellSpawnValidationMC ----
\* Model-checking settings for ShellSpawnValidation.
EXTENDS ShellSpawnValidation

\* Sabotage: the pre-fix spawn site reads the setting raw and skips the
\* allowlist gate (`getExecaShellPath() || getShell()`). Must fail
\* SpawnShellIsValidated only.
RawSettingRead(cfg, det) == IF cfg /= "unset" THEN cfg ELSE Gated(det)

\* Sabotage: a possible over-fix - the spawn ignores the setting and always
\* uses machine detection. Must fail AllowlistedSettingSpawnsVerbatim only.
IgnoreSetting(cfg, det) == Gated(det)

====
