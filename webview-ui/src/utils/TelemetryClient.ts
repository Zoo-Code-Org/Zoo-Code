import posthog from "posthog-js"

import { type TelemetrySetting, isTelemetryOptedIn } from "@roo-code/types"

class TelemetryClient {
	private static instance: TelemetryClient
	private telemetryEnabled = false
	private initialized = false

	public updateTelemetryState(
		telemetrySetting: TelemetrySetting,
		apiKey?: string,
		distinctId?: string,
		vscodeTelemetryEnabled: boolean = true,
	) {
		if (!isTelemetryOptedIn(telemetrySetting) || !apiKey || !distinctId || !vscodeTelemetryEnabled) {
			if (this.telemetryEnabled) {
				this.telemetryEnabled = false
				posthog.reset()
				posthog.opt_out_capturing()
			}
			return
		}

		if (!this.initialized) {
			posthog.init(apiKey, {
				api_host: "https://us.i.posthog.com",
				persistence: "localStorage",
				advanced_disable_flags: true,
				request_batching: false,
				enable_recording_console_log: false,
				disable_external_dependency_loading: true,
				disable_session_recording: true,
				disable_surveys: true,
				enable_heatmaps: false,
				capture_performance: false,
				capture_exceptions: false,
				capture_pageview: false,
				capture_pageleave: false,
				autocapture: false,
			})
			this.initialized = true
		}

		if (!this.telemetryEnabled) {
			posthog.opt_in_capturing({ captureEventName: false })
		}
		posthog.identify(distinctId)
		this.telemetryEnabled = true
	}

	public static getInstance(): TelemetryClient {
		if (!TelemetryClient.instance) {
			TelemetryClient.instance = new TelemetryClient()
		}

		return TelemetryClient.instance
	}

	public capture(eventName: string, properties?: Record<string, unknown>) {
		if (this.telemetryEnabled) {
			try {
				posthog.capture(eventName, {
					appName: process.env.PKG_NAME,
					appVersion: process.env.PKG_VERSION,
					releaseChannel: process.env.PKG_RELEASE_CHANNEL || "stable",
					...properties,
				})
			} catch (_error) {
				// Silently fail if there's an error capturing an event.
			}
		}
	}
}

export const telemetryClient = TelemetryClient.getInstance()
