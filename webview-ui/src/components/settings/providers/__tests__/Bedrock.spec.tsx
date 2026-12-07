import React from "react"
import { act, render, screen, fireEvent } from "@/utils/test-utils"
import { Bedrock } from "../Bedrock"
import { BedrockModelsMessageType, type ProviderSettings, type OrganizationAllowList } from "@roo-code/types"
import { vscode } from "@/utils/vscode"

vi.mock("@/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))

// Mock the vscrui Checkbox component
vi.mock("vscrui", () => ({
	Checkbox: ({ children, checked, onChange }: any) => (
		<label data-testid={`checkbox-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}>
			<input
				type="checkbox"
				checked={checked}
				onChange={() => onChange(!checked)} // Toggle the checked state
				data-testid={`checkbox-input-${children?.toString().replace(/\s+/g, "-").toLowerCase()}`}
			/>
			{children}
		</label>
	),
}))

// Mock the VSCodeTextField component
vi.mock("@vscode/webview-ui-toolkit/react", () => ({
	VSCodeTextField: ({
		children,
		value,
		onInput,
		placeholder,
		className,
		style,
		"data-testid": dataTestId,
		...rest
	}: any) => {
		// For all text fields - apply data-testid directly to input if provided
		return (
			<div
				data-testid={dataTestId ? `${dataTestId}-text-field` : "vscode-text-field"}
				className={className}
				style={style}>
				{children}
				<input
					type="text"
					value={value}
					onChange={(e) => onInput && onInput(e)}
					placeholder={placeholder}
					data-testid={dataTestId}
					{...rest}
				/>
			</div>
		)
	},
	VSCodeRadio: () => <div>Radio</div>,
	VSCodeRadioGroup: ({ children }: any) => <div>{children}</div>,
}))

// Mock the translation hook
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string) => key,
	}),
}))

// Mock the UI components
vi.mock("@src/components/ui", () => ({
	Select: ({ children, value, onValueChange }: any) => (
		<select value={value} onChange={(e) => onValueChange && onValueChange(e.target.value)}>
			{children}
		</select>
	),
	SelectContent: ({ children }: any) => <>{children}</>,
	SelectItem: ({ children, value }: any) => <option value={value}>{children}</option>,
	SelectTrigger: ({ children }: any) => <>{children}</>,
	SelectValue: () => null,
	StandardTooltip: ({ children }: any) => <div>{children}</div>,
}))

// Mock the constants
vi.mock("../../constants", () => ({
	AWS_REGIONS: [{ value: "us-east-1", label: "US East (N. Virginia)" }],
}))

describe("Bedrock Component", () => {
	const mockSetApiConfigurationField = vi.fn()

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it.each([
		["arn:aws:bedrock:eu-west-3::foundation-model/amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"],
		[
			"arn:aws:bedrock:eu-west-3:123456789012:application-inference-profile/custom",
			"arn:aws:bedrock:eu-west-3:123456789012:application-inference-profile/custom",
		],
	])("previews custom ARN routing without applying checkbox prefixes: %s", (awsCustomArn, expected) => {
		render(
			<Bedrock
				apiConfiguration={{
					awsCustomArn,
					awsRegion: "eu-west-3",
					awsUseCrossRegionInference: true,
					awsUseGlobalInference: true,
				}}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)
		expect(screen.getByTestId("bedrock-request-model").querySelector("code")?.textContent).toBe(expected)
		expect(screen.getByText("settings:providers.awsArnRouting")).toBeInTheDocument()
		expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
	})

	it.each([undefined, "", "   "])(
		"shows a placeholder and ARN guidance while the custom ARN is still empty: %j",
		(awsCustomArn) => {
			render(
				<Bedrock
					apiConfiguration={{
						apiModelId: "custom-arn",
						awsCustomArn,
						awsRegion: "eu-west-3",
						awsUseCrossRegionInference: true,
					}}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)
			expect(screen.getByTestId("bedrock-request-model").querySelector("code")?.textContent).toBe("—")
			expect(screen.getByText("settings:providers.awsArnRouting")).toBeInTheDocument()
		},
	)

	it.each<[OrganizationAllowList, boolean]>([
		[{ allowAll: true, providers: {} }, true],
		[{ allowAll: false, providers: { bedrock: { allowAll: true } } }, true],
		[{ allowAll: false, providers: { bedrock: { allowAll: false, models: ["amazon.nova-pro-v1:0"] } } }, false],
		[{ allowAll: false, providers: {} }, false],
	])("respects organization catalogue restrictions: %j", (organizationAllowList, visible) => {
		render(
			<Bedrock
				apiConfiguration={{ awsRegion: "eu-west-3" }}
				organizationAllowList={organizationAllowList}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)
		expect(!!screen.queryByRole("button", { name: "settings:providers.awsCatalogRefresh" })).toBe(visible)
	})

	const discoveredArn = "arn:aws:bedrock:eu-west-3:123456789012:inference-profile/eu.model"

	const selectDiscoveredArn = (apiConfiguration: ProviderSettings) => {
		render(<Bedrock apiConfiguration={apiConfiguration} setApiConfigurationField={mockSetApiConfigurationField} />)
		fireEvent.click(screen.getByRole("button", { name: "settings:providers.awsCatalogRefresh" }))
		const request = vi.mocked(vscode.postMessage).mock.calls[0][0]
		const arn = discoveredArn
		act(() =>
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: BedrockModelsMessageType.bedrockModels,
						requestId: request.requestId,
						bedrockModels: [{ arn, name: "Discovered", kind: "geographic" }],
					},
				}),
			),
		)
		const catalogSelect = screen.getByRole("option", { name: /Discovered/ }).closest("select")!
		fireEvent.change(catalogSelect, { target: { value: arn } })
	}

	it("selects a discovered ARN into the edit buffer without saving or enabling routing", () => {
		selectDiscoveredArn({ awsRegion: "eu-west-3", awsCustomArnBaseModelId: "other", modelMaxTokens: 8192 })

		// A new ARN starts from detection again, matching manual ARN entry.
		expect(mockSetApiConfigurationField.mock.calls).toEqual([
			["apiModelId", "custom-arn"],
			["awsCustomArn", discoveredArn],
			["awsCustomArnBaseModelId", ""],
			["awsModelContextWindow", undefined],
			["reasoningEffort", undefined],
			["modelMaxTokens", undefined],
			["modelMaxThinkingTokens", undefined],
		])
		expect(vscode.postMessage).toHaveBeenCalledTimes(1)
	})

	it("keeps the underlying model choice when the current ARN is selected again", () => {
		selectDiscoveredArn({ awsRegion: "eu-west-3", awsCustomArn: discoveredArn, awsCustomArnBaseModelId: "other" })

		expect(mockSetApiConfigurationField.mock.calls).toEqual([["apiModelId", "custom-arn"]])
	})

	it.each(["awsGlobalInference", "awsCrossRegion"])("buffers explicit routing opt-in: %s", (label) => {
		render(
			<Bedrock
				apiConfiguration={{ apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0" }}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)
		fireEvent.click(screen.getByLabelText(`settings:providers.${label}`))
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
			label === "awsGlobalInference" ? "awsUseGlobalInference" : "awsUseCrossRegionInference",
			true,
		)
		expect(vscode.postMessage).not.toHaveBeenCalled()
	})

	it.each([
		[false, false, "anthropic.claude-sonnet-4-5-20250929-v1:0"],
		[true, false, "eu.anthropic.claude-sonnet-4-5-20250929-v1:0"],
		[true, true, "global.anthropic.claude-sonnet-4-5-20250929-v1:0"],
	] as const)(
		"previews the effective model for cross-region=%s global=%s",
		(awsUseCrossRegionInference, awsUseGlobalInference, expected) => {
			render(
				<Bedrock
					apiConfiguration={{
						apiModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
						awsRegion: "eu-west-3",
						awsUseCrossRegionInference,
						awsUseGlobalInference,
					}}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)
			expect(screen.getByTestId("bedrock-request-model")).toHaveTextContent(expected)
			expect(screen.getByText("settings:providers.awsGlobalInferenceDescription")).toBeInTheDocument()
			expect(screen.getByText("settings:providers.awsCrossRegionDescription")).toBeInTheDocument()
			expect(mockSetApiConfigurationField).not.toHaveBeenCalled()
		},
	)

	// Amazon Ergo 1.0 has only US and Global profiles, so the preview follows its own route.
	it.each([
		["eu-west-3", true, false, "—"],
		["eu-west-3", false, true, "global.amazon.ergo-1.0"],
		["us-east-1", true, false, "us.amazon.ergo-1.0"],
	] as const)(
		"previews the Ergo route in %s for cross-region=%s global=%s",
		(awsRegion, awsUseCrossRegionInference, awsUseGlobalInference, expected) => {
			render(
				<Bedrock
					apiConfiguration={{
						apiModelId: "amazon.ergo-1.0",
						awsRegion,
						awsUseCrossRegionInference,
						awsUseGlobalInference,
					}}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)
			expect(screen.getByTestId("bedrock-request-model").querySelector("code")?.textContent).toBe(expected)
		},
	)

	it.each([
		["foundation-model/amazon.ergo-1.0", true],
		["foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0", false],
		["inference-profile/us.amazon.ergo-1.0", false],
		["application-inference-profile/opaque", false],
		["prompt-router/opaque", false],
	] as const)("shows Global inference and matching routing guidance for ARN %s: %s", (resource, visible) => {
		render(
			<Bedrock
				apiConfiguration={{
					apiModelId: "custom-arn",
					awsCustomArn: `arn:aws:bedrock:us-east-1:123456789012:${resource}`,
					awsCustomArnBaseModelId: "amazon.ergo-1.0",
				}}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)
		const checkbox = screen.queryByTestId("checkbox-input-settings:providers.awsglobalinference")
		if (visible) {
			expect(checkbox).toBeInTheDocument()
			fireEvent.click(checkbox!)
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseGlobalInference", true)
			// The checkboxes route an Ergo foundation-model ARN, so the "ARN controls routing" note is wrong here.
			expect(screen.queryByText("settings:providers.awsArnRouting")).not.toBeInTheDocument()
		} else {
			expect(checkbox).not.toBeInTheDocument()
			expect(screen.getByText("settings:providers.awsArnRouting")).toBeInTheDocument()
		}
	})

	it.each([
		["amazon.ergo-1.0", true],
		["anthropic.claude-sonnet-4-5-20250929-v1:0", true],
		["amazon.nova-micro-v1:0", false],
	] as const)("keeps Global capability for model %s: %s", (apiModelId, visible) => {
		render(<Bedrock apiConfiguration={{ apiModelId }} setApiConfigurationField={mockSetApiConfigurationField} />)
		expect(!!screen.queryByTestId("checkbox-input-settings:providers.awsglobalinference")).toBe(visible)
	})

	it("should show text field when VPC endpoint checkbox is checked", () => {
		// Initial render with checkbox unchecked
		const apiConfiguration: Partial<ProviderSettings> = {
			awsBedrockEndpoint: "",
			awsUseProfile: true, // Use profile to avoid rendering other text fields
		}

		render(
			<Bedrock
				apiConfiguration={apiConfiguration as ProviderSettings}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)

		// Text field should not be visible initially
		expect(screen.queryByTestId("vpc-endpoint-input")).not.toBeInTheDocument()

		// Click the checkbox
		fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"))

		// Text field should now be visible
		expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()
	})

	it("should hide text field when VPC endpoint checkbox is unchecked", () => {
		// Initial render with checkbox checked
		const apiConfiguration: Partial<ProviderSettings> = {
			awsBedrockEndpoint: "https://example.com",
			awsBedrockEndpointEnabled: true, // Need to explicitly set this to true
			awsUseProfile: true, // Use profile to avoid rendering other text fields
		}

		render(
			<Bedrock
				apiConfiguration={apiConfiguration as ProviderSettings}
				setApiConfigurationField={mockSetApiConfigurationField}
			/>,
		)

		// Text field should be visible initially
		expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()

		// Click the checkbox to uncheck it
		fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"))

		// Text field should now be hidden
		expect(screen.queryByTestId("vpc-endpoint-input")).not.toBeInTheDocument()

		// Should call setApiConfigurationField to update the enabled flag
		expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpointEnabled", false)
	})

	// Test Scenario 1: Input Validation Test
	describe("Input Validation", () => {
		it("should accept valid URL formats", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Find the input field
			const inputField = screen.getByTestId("vpc-endpoint-input")
			expect(inputField).toBeInTheDocument()

			// Test with a valid URL
			fireEvent.change(inputField, { target: { value: "https://bedrock.us-east-1.amazonaws.com" } })

			// Verify the configuration field was updated with the valid URL
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith(
				"awsBedrockEndpoint",
				"https://bedrock.us-east-1.amazonaws.com",
			)
		})

		it("should handle empty URL input", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://example.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Find the input field
			const inputField = screen.getByTestId("vpc-endpoint-input")

			// Clear the field
			fireEvent.change(inputField, { target: { value: "" } })

			// Verify the configuration field was updated with empty string
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpoint", "")
		})
	})

	// Test Scenario 2: Edge Case Tests
	describe("Edge Cases", () => {
		it("should preserve endpoint URL when toggling checkbox multiple times", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://bedrock-vpc.example.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Initial state: checkbox checked, URL visible
			expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()
			expect(screen.getByTestId("vpc-endpoint-input")).toHaveValue("https://bedrock-vpc.example.com")

			// Uncheck the checkbox
			fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"))

			// Verify endpoint enabled was set to false
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpointEnabled", false)

			// Check the checkbox again
			fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"))

			// Verify endpoint enabled was set to true
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpointEnabled", true)

			// Verify the URL field is visible again
			expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()
		})

		it("should handle very long endpoint URLs", () => {
			const veryLongUrl =
				"https://bedrock-vpc-endpoint-with-a-very-long-name-that-might-cause-issues-in-some-ui-components.region-1.amazonaws.com/api/v1/endpoint"

			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: veryLongUrl,
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Verify the long URL is displayed correctly
			expect(screen.getByTestId("vpc-endpoint-input")).toHaveValue(veryLongUrl)

			// Change the URL to something else
			fireEvent.change(screen.getByTestId("vpc-endpoint-input"), {
				target: { value: "https://shorter-url.com" },
			})

			// Verify the configuration was updated
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpoint", "https://shorter-url.com")
		})
	})

	// Test Scenario 3: UI Elements Tests
	describe("UI Elements", () => {
		it("should display example URLs when VPC endpoint checkbox is checked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://example.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Check that the VPC endpoint input is visible
			expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()

			// Check for the example URLs section
			// Since we don't have a specific testid for the examples section,
			// we'll check for the text content
			expect(screen.getByText("settings:providers.awsBedrockVpc.examples")).toBeInTheDocument()
			expect(screen.getByText("• https://vpce-xxx.bedrock.region.vpce.amazonaws.com/")).toBeInTheDocument()
			expect(screen.getByText("• https://gateway.my-company.com/route/app/bedrock")).toBeInTheDocument()
		})

		it("should hide example URLs when VPC endpoint checkbox is unchecked", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://example.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Initially the examples should be visible
			expect(screen.getByText("settings:providers.awsBedrockVpc.examples")).toBeInTheDocument()

			// Uncheck the VPC endpoint checkbox
			fireEvent.click(screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"))

			// Now the examples should be hidden
			expect(screen.queryByText("settings:providers.awsBedrockVpc.examples")).not.toBeInTheDocument()
			expect(screen.queryByText("• https://vpce-xxx.bedrock.region.vpce.amazonaws.com/")).not.toBeInTheDocument()
			expect(screen.queryByText("• https://gateway.my-company.com/route/app/bedrock")).not.toBeInTheDocument()
		})
	})

	// Test Scenario 4: Error Handling Tests
	describe("Error Handling", () => {
		it("should handle invalid endpoint URLs gracefully", () => {
			const apiConfiguration: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfiguration as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Find the input field
			const inputField = screen.getByTestId("vpc-endpoint-input")

			// Enter an invalid URL (missing protocol)
			fireEvent.change(inputField, { target: { value: "invalid-url" } })

			// The component should still update the configuration
			// (URL validation would typically happen at a higher level or when used)
			expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsBedrockEndpoint", "invalid-url")
		})
	})

	// Test Scenario 5: Persistence Tests
	describe("Persistence", () => {
		it("should initialize with the correct state from apiConfiguration", () => {
			// Test with endpoint enabled
			const apiConfigurationEnabled: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://custom-endpoint.aws.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			const { unmount } = render(
				<Bedrock
					apiConfiguration={apiConfigurationEnabled as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Verify checkbox is checked and endpoint is visible
			expect(
				screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"),
			).toBeChecked()
			expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()
			expect(screen.getByTestId("vpc-endpoint-input")).toHaveValue("https://custom-endpoint.aws.com")

			unmount()

			// Test with endpoint disabled
			const apiConfigurationDisabled: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://custom-endpoint.aws.com",
				awsBedrockEndpointEnabled: false,
				awsUseProfile: true,
			}

			render(
				<Bedrock
					apiConfiguration={apiConfigurationDisabled as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Verify checkbox is unchecked and endpoint is not visible
			expect(
				screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"),
			).not.toBeChecked()
			expect(screen.queryByTestId("vpc-endpoint-input")).not.toBeInTheDocument()
		})

		it("should update state when apiConfiguration changes", () => {
			// Initial render with endpoint disabled
			const apiConfigurationInitial: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://initial-endpoint.aws.com",
				awsBedrockEndpointEnabled: false,
				awsUseProfile: true,
			}

			const { rerender } = render(
				<Bedrock
					apiConfiguration={apiConfigurationInitial as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Verify initial state
			expect(
				screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"),
			).not.toBeChecked()
			expect(screen.queryByTestId("vpc-endpoint-input")).not.toBeInTheDocument()

			// Update with new configuration
			const apiConfigurationUpdated: Partial<ProviderSettings> = {
				awsBedrockEndpoint: "https://updated-endpoint.aws.com",
				awsBedrockEndpointEnabled: true,
				awsUseProfile: true,
			}

			rerender(
				<Bedrock
					apiConfiguration={apiConfigurationUpdated as ProviderSettings}
					setApiConfigurationField={mockSetApiConfigurationField}
				/>,
			)

			// Verify updated state
			expect(
				screen.getByTestId("checkbox-input-settings:providers.awsbedrockvpc.usecustomvpcendpoint"),
			).toBeChecked()
			expect(screen.getByTestId("vpc-endpoint-input")).toBeInTheDocument()
			expect(screen.getByTestId("vpc-endpoint-input")).toHaveValue("https://updated-endpoint.aws.com")
		})

		// Test Scenario 6: Authentication Method Selection Tests
		describe("Authentication Method Selection", () => {
			it("should display credentials option as selected when neither awsUseProfile nor awsUseApiKey is true", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: false,
					awsUseApiKey: false,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				// Find the first select element (authentication method)
				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				expect(authSelect).toHaveValue("credentials")
			})

			it("should display profile option as selected when awsUseProfile is true", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: true,
					awsUseApiKey: false,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				expect(authSelect).toHaveValue("profile")
			})

			it("should display apikey option as selected when awsUseApiKey is true", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: false,
					awsUseApiKey: true,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				expect(authSelect).toHaveValue("apikey")
			})

			it("should call setApiConfigurationField correctly when switching to profile", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: false,
					awsUseApiKey: false,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				fireEvent.change(authSelect, { target: { value: "profile" } })

				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseApiKey", false)
				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseProfile", true)
			})

			it("should call setApiConfigurationField correctly when switching to apikey", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: false,
					awsUseApiKey: false,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				fireEvent.change(authSelect, { target: { value: "apikey" } })

				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseApiKey", true)
				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseProfile", false)
			})

			it("should call setApiConfigurationField correctly when switching to credentials", () => {
				const apiConfiguration: Partial<ProviderSettings> = {
					awsUseProfile: true,
					awsUseApiKey: false,
				}

				render(
					<Bedrock
						apiConfiguration={apiConfiguration as ProviderSettings}
						setApiConfigurationField={mockSetApiConfigurationField}
					/>,
				)

				const selectInputs = screen.getAllByRole("combobox")
				const authSelect = selectInputs[0] as HTMLSelectElement
				fireEvent.change(authSelect, { target: { value: "credentials" } })

				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseApiKey", false)
				expect(mockSetApiConfigurationField).toHaveBeenCalledWith("awsUseProfile", false)
			})
		})
	})

	describe("1M context and service tier options", () => {
		const oneMillionCheckbox = "checkbox-settings:providers.awsbedrock1mcontextbetalabel"
		const serviceTierLabel = "settings:providers.awsServiceTier"
		const appProfileArn = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abcd1234efgh"
		const renderBedrock = (settings: Partial<ProviderSettings>) =>
			render(<Bedrock apiConfiguration={settings} setApiConfigurationField={mockSetApiConfigurationField} />)
		const renderCustomArn = (awsCustomArnBaseModelId?: string) =>
			renderBedrock({ apiModelId: "custom-arn", awsCustomArn: appProfileArn, awsCustomArnBaseModelId })

		it("offers the 1M context option, not service tiers, for a regular Opus 4.8 model", () => {
			renderBedrock({ apiModelId: "anthropic.claude-opus-4-8" })

			expect(screen.getByTestId(oneMillionCheckbox)).toBeInTheDocument()
			expect(screen.queryByText(serviceTierLabel)).not.toBeInTheDocument()
		})

		it("offers service tiers, not the 1M context option, for a regular Nova model", () => {
			renderBedrock({ apiModelId: "amazon.nova-lite-v1:0" })

			expect(screen.getByText(serviceTierLabel)).toBeInTheDocument()
			expect(screen.queryByTestId(oneMillionCheckbox)).not.toBeInTheDocument()
		})

		it("ignores a leftover custom ARN base model when a regular model is selected", () => {
			renderBedrock({ apiModelId: "amazon.nova-lite-v1:0", awsCustomArnBaseModelId: "anthropic.claude-opus-4-8" })

			expect(screen.getByText(serviceTierLabel)).toBeInTheDocument()
			expect(screen.queryByTestId(oneMillionCheckbox)).not.toBeInTheDocument()
		})

		it("offers the 1M context option when the custom ARN's base model supports it", () => {
			renderCustomArn("anthropic.claude-opus-4-8")

			expect(screen.getByTestId(oneMillionCheckbox)).toBeInTheDocument()
			expect(screen.queryByText(serviceTierLabel)).not.toBeInTheDocument()
		})

		it("offers service tiers when the custom ARN's base model supports them", () => {
			renderCustomArn("amazon.nova-lite-v1:0")

			expect(screen.getByText(serviceTierLabel)).toBeInTheDocument()
			expect(screen.queryByTestId(oneMillionCheckbox)).not.toBeInTheDocument()
		})

		it("hides both options when the custom ARN's base model is unknown", () => {
			renderCustomArn()

			expect(screen.queryByTestId(oneMillionCheckbox)).not.toBeInTheDocument()
			expect(screen.queryByText(serviceTierLabel)).not.toBeInTheDocument()
		})
	})
})
