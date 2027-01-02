import { CloudService } from "@roo-code/cloud"
import type { OrganizationAllowList, ProviderSettings } from "@roo-code/types"

import { t } from "../../i18n"
import { ProfileValidator } from "../../shared/ProfileValidator"
import { OrganizationAllowListViolationError } from "../../utils/errors"

/** Refuses a profile that the organization's policy blocks. Without `allowList`, by the policy at this moment. */
export function assertProfileAllowed(profile: ProviderSettings, allowList?: OrganizationAllowList) {
	const policy = allowList ?? (CloudService.hasInstance() ? CloudService.instance.getAllowList() : undefined)
	if (!policy || ProfileValidator.isProfileAllowed(profile, policy)) return
	throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
}
