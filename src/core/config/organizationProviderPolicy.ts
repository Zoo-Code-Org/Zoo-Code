import { CloudService } from "@roo-code/cloud"
import {
	ORGANIZATION_ALLOW_ALL,
	providerIdentifiers,
	type OrganizationAllowList,
	type ProviderSettings,
} from "@roo-code/types"

import { t } from "../../i18n"
import { ProfileValidator } from "../../shared/ProfileValidator"
import { OrganizationAllowListViolationError } from "../../utils/errors"

function getCurrentAllowList(): OrganizationAllowList {
	try {
		// CloudService reads the latest cached policy synchronously.
		return CloudService.instance.getAllowList()
	} catch {
		// Match getState() for runtimes without an initialized CloudService.
		return ORGANIZATION_ALLOW_ALL
	}
}

export function assertProviderProfileAllowed(profile: ProviderSettings, allowList = getCurrentAllowList()): void {
	// An unset provider uses the Anthropic handler.
	const effectiveProfile = profile.apiProvider ? profile : { ...profile, apiProvider: providerIdentifiers.anthropic }
	if (!ProfileValidator.isProfileAllowed(effectiveProfile, allowList)) {
		throw new OrganizationAllowListViolationError(t("common:errors.violated_organization_allowlist"))
	}
}
