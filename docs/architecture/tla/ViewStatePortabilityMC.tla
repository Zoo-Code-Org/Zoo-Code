---- MODULE ViewStatePortabilityMC ----
\* Model-checking settings for ViewStatePortability. Each variant cfg maps Mode to one mode below.
EXTENDS ViewStatePortability

UpdateSettingsContinuesMode == "UpdateSettingsContinues"
SetValuesFilterBrokenMode == "SetValuesFilterBroken"
ImportGuardBrokenMode == "ImportGuardBroken"
HasOwnReplacedWithInMode == "HasOwnReplacedWithIn"
GetConfigurationLeakMode == "GetConfigurationLeak"
GetProfileTruthinessMode == "GetProfileTruthiness"

====
