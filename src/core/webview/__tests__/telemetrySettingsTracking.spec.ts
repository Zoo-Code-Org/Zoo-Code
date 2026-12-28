import { TelemetryService } from "@roo-code/telemetry"
import { TelemetryEventName } from "@roo-code/types"

it("captures a telemetry settings change with both values", () => {
	const service = TelemetryService.createInstance([])
	const capture = vi.spyOn(service, "captureEvent")
	service.captureTelemetrySettingsChanged("enabled", "disabled")
	expect(capture).toHaveBeenCalledWith(TelemetryEventName.TELEMETRY_SETTINGS_CHANGED, {
		previousSetting: "enabled",
		newSetting: "disabled",
	})
})
