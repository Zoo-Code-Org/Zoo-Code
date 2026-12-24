import type { OrganizationAllowList, ProviderSettings } from "@roo-code/types"

import { t } from "../../i18n"
import { ProfileValidator } from "../../shared/ProfileValidator"
import { OrganizationAllowListViolationError } from "../../utils/errors"

/** Refuses a profile that the organization's policy blocks. */
export function assertProfileAllowed(profile: ProviderSettings, allowList: OrganizationAllowList) {
	if (ProfileValidator.isProfileAllowed(profile, allowList)) return
	throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
}
