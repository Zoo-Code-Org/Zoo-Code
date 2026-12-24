import posthog from "posthog-js"

let telemetryClient: typeof import("@src/utils/TelemetryClient").telemetryClient

vi.mock("posthog-js", () => ({
	default: {
		init: vi.fn(),
		reset: vi.fn(),
		opt_in_capturing: vi.fn(),
		opt_out_capturing: vi.fn(),
		identify: vi.fn(),
		capture: vi.fn(),
	},
}))

describe("TelemetryClient", () => {
	beforeEach(async () => {
		vi.resetModules()
		;({ telemetryClient } = await import("@src/utils/TelemetryClient"))
		vi.clearAllMocks()
	})

	/**
	 * Test the singleton pattern
	 */
	it("should be a singleton", () => {
		// Basic test to verify the service exists
		expect(telemetryClient).toBeDefined()

		// Get the constructor via prototype
		const constructor = Object.getPrototypeOf(telemetryClient).constructor

		// Verify static getInstance returns the same instance
		expect(constructor.getInstance()).toBe(telemetryClient)
		expect(constructor.getInstance()).toBe(constructor.getInstance())
	})

	/**
	 * Tests for the updateTelemetryState method
	 */
	describe("updateTelemetryState", () => {
		it.each(["disabled", "unset", "vscode-off"] as const)(
			"revokes SDK consent for %s and restores the ID when enabled again",
			(revocation) => {
				telemetryClient.updateTelemetryState("enabled", "test-key", "test-user")
				telemetryClient.updateTelemetryState(
					revocation === "vscode-off" ? "enabled" : revocation,
					"test-key",
					"test-user",
					revocation !== "vscode-off",
				)

				expect(vi.mocked(posthog.reset).mock.invocationCallOrder[0]).toBeLessThan(
					vi.mocked(posthog.opt_out_capturing).mock.invocationCallOrder[0],
				)
				expect(posthog.opt_out_capturing).toHaveBeenCalledTimes(1)
				telemetryClient.capture("after_revocation")
				expect(posthog.capture).not.toHaveBeenCalled()

				telemetryClient.updateTelemetryState("enabled", "test-key", "test-user")
				expect(posthog.init).toHaveBeenCalledTimes(1)
				expect(posthog.opt_in_capturing).toHaveBeenCalledTimes(2)
				expect(posthog.identify).toHaveBeenNthCalledWith(2, "test-user")
			},
		)

		it("initializes PostHog when telemetry is enabled with API key and distinctId", () => {
			// Arrange
			const API_KEY = "test-api-key"
			const DISTINCT_ID = "test-user-id"

			// Act
			telemetryClient.updateTelemetryState("enabled", API_KEY, DISTINCT_ID)

			// Assert
			expect(posthog.init).toHaveBeenCalledWith(
				API_KEY,
				expect.objectContaining({
					api_host: "https://us.i.posthog.com",
					persistence: "localStorage",
					advanced_disable_flags: true,
					enable_heatmaps: false,
				}),
			)

			expect(vi.mocked(posthog.identify).mock.calls).toEqual([[DISTINCT_ID]])
		})

		it("doesn't initialize PostHog when telemetry is disabled", () => {
			// Act
			telemetryClient.updateTelemetryState("disabled")

			// Assert
			expect(posthog.init).not.toHaveBeenCalled()
		})

		it("doesn't initialize PostHog when telemetry is unset, even with credentials present (opt-in default)", () => {
			// "unset" means the user has not answered the consent banner yet, so the webview
			// must not initialize PostHog -- telemetry is opt-in, and only "enabled" sends.
			const API_KEY = "test-api-key"
			const DISTINCT_ID = "test-user-id"

			telemetryClient.updateTelemetryState("unset", API_KEY, DISTINCT_ID)

			expect(posthog.init).not.toHaveBeenCalled()
		})

		it("doesn't initialize PostHog when telemetry is unset and credentials are missing", () => {
			// Act
			telemetryClient.updateTelemetryState("unset")

			// Assert
			expect(posthog.init).not.toHaveBeenCalled()
		})

		it("doesn't initialize PostHog when vscode.env.isTelemetryEnabled is false, even with an explicit Accept", () => {
			// Regression test: the webview's own PostHog client must respect the live VS
			// Code global telemetry toggle the same way the extension-side gate does --
			// otherwise a user's explicit Accept can still send events while VS Code's
			// global telemetry is disabled.
			const API_KEY = "test-api-key"
			const DISTINCT_ID = "test-user-id"

			telemetryClient.updateTelemetryState("enabled", API_KEY, DISTINCT_ID, false)

			expect(posthog.init).not.toHaveBeenCalled()
		})

		it("initializes PostHog when vscode.env.isTelemetryEnabled is true and the user opted in", () => {
			const API_KEY = "test-api-key"
			const DISTINCT_ID = "test-user-id"

			telemetryClient.updateTelemetryState("enabled", API_KEY, DISTINCT_ID, true)

			expect(posthog.init).toHaveBeenCalledWith(
				API_KEY,
				expect.objectContaining({
					api_host: "https://us.i.posthog.com",
					persistence: "localStorage",
					advanced_disable_flags: true,
					enable_heatmaps: false,
				}),
			)
		})

		it("defaults vscodeTelemetryEnabled to true when the argument is omitted", () => {
			// Callers on an old build (or during a state-hydration race) that don't yet
			// pass this argument must not have telemetry silently disabled as a side effect.
			const API_KEY = "test-api-key"
			const DISTINCT_ID = "test-user-id"

			telemetryClient.updateTelemetryState("enabled", API_KEY, DISTINCT_ID)

			expect(posthog.init).toHaveBeenCalled()
		})
	})

	/**
	 * Tests for the capture method
	 */
	describe("capture", () => {
		it("captures events when telemetry is enabled", () => {
			// Arrange - set telemetry to enabled
			telemetryClient.updateTelemetryState("enabled", "test-key", "test-user")
			vi.clearAllMocks() // Clear previous calls

			// Act
			telemetryClient.capture("test_event", { property: "value" })

			// Assert
			expect(posthog.capture).toHaveBeenCalledWith(
				"test_event",
				expect.objectContaining({
					property: "value",
					releaseChannel: "stable",
				}),
			)
		})

		it("doesn't capture events when telemetry is disabled", () => {
			// Arrange - set telemetry to disabled
			telemetryClient.updateTelemetryState("disabled")
			vi.clearAllMocks() // Clear previous calls

			// Act
			telemetryClient.capture("test_event")

			// Assert
			expect(posthog.capture).not.toHaveBeenCalled()
		})

		/**
		 * This test verifies that no telemetry events are captured when
		 * the telemetry setting is unset, further documenting the expected behavior
		 */
		it("doesn't capture events when telemetry is unset", () => {
			// Arrange - set telemetry to unset
			telemetryClient.updateTelemetryState("unset", "test-key", "test-user")
			vi.clearAllMocks() // Clear previous calls

			// Act
			telemetryClient.capture("test_event", { property: "test value" })

			// Assert
			expect(posthog.capture).not.toHaveBeenCalled()
		})
	})
})
