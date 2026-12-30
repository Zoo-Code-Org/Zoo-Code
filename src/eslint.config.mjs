import { config } from "@roo-code/config-eslint/base"
import {
	abortSubstringSelector,
	apiProviderHygieneConfig,
	apiProviderTestSelectors,
	apiSpecSleepConfig,
	apiSpecTsIgnoreConfig,
} from "@roo-code/config-eslint/api-provider-hygiene"
import { createI18nDotKeyConfig, getI18nDotKeySelectors } from "@roo-code/config-eslint/i18n-keys"
import { createProviderIdentifierConfig } from "@roo-code/config-eslint/provider-identifiers"
import { providerIdentifiers, retiredProviderIdentifiers } from "@roo-code/types/provider-identifiers"

// Tests must not read files 3+ levels above the test file (see the test override below).
const testPathTraversalSelectors = [
	{
		// Catches path.resolve(..., "../../..") — the three-level literal ends here.
		selector: "CallExpression > Literal[value=/\\.\\.\\W\\.\\.\\W\\.\\.$/]",
		message:
			"Do not read files 3+ levels above the test file. Tests reading root-level config must run in a dedicated non-Turbo-cached CI step.",
	},
	{
		// Catches readFile("../../../.coderabbit.yaml") — three-level traversal
		// embedded inside a longer path string. Scoped to FS-reading calls so
		// vi.mock("../../../module") (module paths, not file reads) is not flagged.
		// Matches both bare readFileSync(...) and fs.readFileSync(...).
		selector:
			":matches(CallExpression[callee.name=/^(readFile|readFileSync|open|openSync|stat|statSync|access|accessSync|watch|watchFile|readdir|readdirSync)/], CallExpression[callee.property.name=/^(readFile|readFileSync|open|openSync|stat|statSync|access|accessSync|watch|watchFile|readdir|readdirSync)/]) > Literal[value=/\\.\\.\\W\\.\\.\\W\\.\\./]",
		message:
			"Do not read files 3+ levels above the test file. Tests reading root-level config must run in a dedicated non-Turbo-cached CI step.",
	},
]

const i18nDotKeyConfig = createI18nDotKeyConfig(`${import.meta.dirname}/i18n/locales/en`)

// Test-utils rollout guardrail: lanes converted to the shared reset helper
// stay converted. Use clearAllMocks from test-utils/reset.
const testResetHelperSelector = {
	selector:
		"CallExpression[callee.object.name='vi'][callee.property.name='clearAllMocks'], CallExpression[callee.object.name='vitest'][callee.property.name='clearAllMocks']",
	message:
		"Use the shared clearAllMocks() helper from src/test-utils/reset instead of calling vi.clearAllMocks() directly.",
}

// src/shared is also bundled into the webview, so its runtime imports come from an allowlist:
// other files in src/shared, ../package.json, and packages that run in the browser.
const sharedWebviewImportMessage =
	"src/shared is also bundled into the webview. Use `import type`, move this code to the extension host, or add a browser-safe module to the allowlist in src/eslint.config.mjs."
const sharedAllowedModules = [
	"\\./(?!.*\\.\\./)", // A file in src/shared that does not go up a level.
	"\\.\\./package\\.json$",
	"@roo-code/types(/|$)",
	"@roo-code/core/browser$",
	"shell-quote$",
]
const sharedDisallowedModuleRegex = `^(?!(${sharedAllowedModules.join("|")}))`
// An esquery regex literal ends at the first "/", so write each "/" as \x2F in the selector.
const sharedDisallowedModuleSelectorRegex = sharedDisallowedModuleRegex.replaceAll("/", "\\x2F")

/** @type {import("eslint").Linter.Config} */
export default [
	...config,
	createProviderIdentifierConfig({ providerIdentifiers, retiredProviderIdentifiers }),
	i18nDotKeyConfig,
	apiProviderHygieneConfig,
	{
		// A later block replaces no-restricted-syntax for the same files, so repeat the i18n selectors.
		...apiProviderHygieneConfig,
		rules: {
			"no-restricted-syntax": [
				"error",
				...apiProviderHygieneConfig.rules["no-restricted-syntax"].slice(1),
				...getI18nDotKeySelectors(i18nDotKeyConfig),
			],
		},
	},
	{
		rules: {
			"prefer-const": ["error", { destructuring: "all" }],

			// Enforced; existing violations are suppressed in eslint-suppressions.json and cleaned up incrementally.
			"@typescript-eslint/no-explicit-any": "error",
			"@typescript-eslint/no-require-imports": "off",
			"@typescript-eslint/ban-ts-comment": "off",
		},
	},
	apiSpecSleepConfig,
	apiSpecTsIgnoreConfig,
	{
		// A Stryker directive gives a short reason. Put longer rationale in the test or a code comment.
		// ignorePattern skips every line that does not contain "Stryker", so only directives are measured.
		rules: {
			"max-len": ["error", { code: 300, ignorePattern: "^(?!.*Stryker).*" }],
		},
	},
	{
		files: ["core/assistant-message/presentAssistantMessage.ts", "core/webview/webviewMessageHandler.ts"],
		rules: {
			"no-case-declarations": "off",
		},
	},
	{
		// The webview bundles src/shared through the @roo/* alias. A value import of vscode or of
		// extension-host code makes the Vite dependency scan fail, and the dev webview stays blank.
		// Type-only imports are erased at compile time, so they stay allowed. Tests are not bundled.
		files: ["shared/**/*.ts"],
		ignores: ["shared/**/__tests__/**"],
		rules: {
			"@typescript-eslint/no-restricted-imports": [
				"error",
				{
					patterns: [
						{
							regex: sharedDisallowedModuleRegex,
							message: sharedWebviewImportMessage,
							allowTypeImports: true,
						},
					],
				},
			],
			// no-restricted-imports does not check require() or import(). The original failure came
			// from a dynamic import, so apply the same allowlist to both. A non-literal path cannot be
			// checked, so it is not allowed. This block replaces no-restricted-syntax for these files,
			// so repeat the i18n selectors.
			"no-restricted-syntax": [
				"error",
				...getI18nDotKeySelectors(i18nDotKeyConfig),
				{
					selector: `:matches(ImportExpression > Literal.source, CallExpression[callee.name='require'] > Literal.arguments)[value=/${sharedDisallowedModuleSelectorRegex}/]`,
					message: sharedWebviewImportMessage,
				},
				{
					selector:
						"ImportExpression[source.type!='Literal'], CallExpression[callee.name='require'][arguments.0.type!='Literal']",
					message: sharedWebviewImportMessage,
				},
			],
		},
	},
	{
		files: ["__mocks__/**/*.js"],
		rules: {
			"no-undef": "off",
		},
	},
	{
		// Ratchet: enforce no-floating-promises directory by directory. Each
		// directory is added here once its floating promises are resolved.
		files: [
			"activate/**/*.ts",
			"core/config/**/*.ts",
			"core/task/**/*.ts",
			"core/tools/**/*.ts",
			"core/webview/**/*.ts",
			"extension.ts",
			"integrations/**/*.ts",
			"services/**/*.ts",
		],
		languageOptions: {
			parserOptions: {
				project: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-floating-promises": "error",
		},
	},
	{
		// Ratchet: flag type assertions (`as X`, `!`) that do not change the type.
		// They hide type errors once an SDK type narrows. Tests are not covered yet.
		files: ["api/**/*.ts"],
		ignores: ["api/**/__tests__/**"],
		languageOptions: {
			parserOptions: {
				project: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-unnecessary-type-assertion": "error",
		},
	},
	{
		// Tests inside __tests__/ directories must not traverse 3+ levels above
		// the test file. That escapes the src/ package root and makes Turbo
		// invisible to cache changes in those files.
		// The workflow test files below are the intentional exceptions: they read
		// root-level config and run in a dedicated non-Turbo CI step.
		files: ["**/__tests__/**/*.test.ts", "**/__tests__/**/*.spec.ts"],
		ignores: [
			"**/services/__tests__/pr-review-state-workflow.test.ts",
			"**/services/__tests__/stale-pr-clock-workflow.test.ts",
			"**/services/__tests__/fork-review-followup-workflow.test.ts",
			"**/services/__tests__/workflow-self-listen.test.ts",
		],
		rules: {
			"no-restricted-syntax": ["error", ...testPathTraversalSelectors, abortSubstringSelector],
		},
	},
	{
		// The four workflow tests ignored above are exempt from the path-traversal selectors
		// because they read root-level config. That exception was never about abort
		// assertions, so re-apply the abort rule for exactly those files.
		files: [
			"**/services/__tests__/pr-review-state-workflow.test.ts",
			"**/services/__tests__/stale-pr-clock-workflow.test.ts",
			"**/services/__tests__/fork-review-followup-workflow.test.ts",
			"**/services/__tests__/workflow-self-listen.test.ts",
		],
		rules: {
			"no-restricted-syntax": ["error", abortSubstringSelector],
		},
	},
	{
		// A later block replaces no-restricted-syntax for the same files, so repeat the traversal selectors.
		files: ["api/**/__tests__/**/*.spec.ts"],
		rules: {
			"no-restricted-syntax": ["error", ...testPathTraversalSelectors, ...apiProviderTestSelectors],
		},
	},
	{
		// Test-utils rollout guardrail: lanes converted to the shared reset
		// helpers stay converted. Use clearAllMocks from test-utils/reset.
		// no-restricted-syntax replaces earlier blocks for the same files, so
		// repeat the traversal selectors here.
		files: [
			"core/config/__tests__/**/*.ts",
			"services/code-index/**/__tests__/**/*.ts",
			"integrations/terminal/**/__tests__/**/*.ts",
		],
		rules: {
			"no-restricted-syntax": [
				"error",
				...testPathTraversalSelectors,
				abortSubstringSelector,
				testResetHelperSelector,
			],
		},
	},
	{
		// Same guardrail for the API provider lane; this block also replaces the
		// API provider hygiene selectors, so repeat those too.
		files: ["api/providers/__tests__/**/*.ts"],
		rules: {
			"no-restricted-syntax": [
				"error",
				...testPathTraversalSelectors,
				...apiProviderTestSelectors,
				testResetHelperSelector,
			],
		},
	},
	{
		ignores: [".stryker-tmp", "webview-ui", "out"],
	},
]
