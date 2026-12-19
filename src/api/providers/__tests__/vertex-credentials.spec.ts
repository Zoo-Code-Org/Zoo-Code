// npx vitest run src/api/providers/__tests__/vertex-credentials.spec.ts

import { generateKeyPairSync } from "node:crypto"

// Mock vscode first to avoid import errors when the provider stack pulls
// transitive vscode-dependent modules during construction.
vitest.mock("vscode", () => ({
	workspace: {
		getConfiguration: () => ({
			get: (_key: string, defaultValue?: unknown) => defaultValue,
		}),
	},
}))

vitest.mock("@roo-code/telemetry", () => ({
	TelemetryService: {
		instance: {
			captureException: vitest.fn(),
		},
	},
}))

// Capture the constructor args passed to GoogleGenAI so we can assert on the
// credentials handed to GoogleAuth via googleAuthOptions.
const googleGenAICtor = vitest.fn()
vitest.mock("@google/genai", () => ({
	GoogleGenAI: vitest.fn().mockImplementation(function (args: unknown) {
		googleGenAICtor(args)
		return {
			models: {
				generateContentStream: vitest.fn(),
				generateContent: vitest.fn(),
			},
		}
	}),
	FunctionCallingConfigMode: { AUTO: "AUTO", ANY: "ANY", NONE: "NONE" },
}))

// Capture the constructor args passed to GoogleAuth (Anthropic-on-Vertex path).
const googleAuthCtor = vitest.fn()
vitest.mock("google-auth-library", () => ({
	GoogleAuth: vitest.fn().mockImplementation(function (args: unknown) {
		googleAuthCtor(args)
		return {/* GoogleAuth instance shape is opaque to these tests */}
	}),
}))

vitest.mock("@anthropic-ai/vertex-sdk", () => ({
	AnthropicVertex: vitest.fn().mockImplementation(function () {
		return {
			messages: { create: vitest.fn() },
		}
	}),
}))

import { GeminiHandler } from "../gemini"
import { VertexHandler } from "../vertex"
import { AnthropicVertexHandler } from "../anthropic-vertex"
import { parseVertexJsonCredentials } from "../utils/vertex-credentials"

const VALID_CREDS = {
	type: "service_account",
	client_email: "test@example.iam.gserviceaccount.com",
	private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
		type: "pkcs8",
		format: "pem",
	}),
}
const VALID_CREDS_JSON = JSON.stringify(VALID_CREDS)

const EXTERNAL_ACCOUNT_JSON = JSON.stringify({ type: "external_account" })

describe("parseVertexJsonCredentials", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>
	let errorSpy: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
		errorSpy = vi.spyOn(console, "error").mockImplementation(function () {})
	})

	afterEach(() => {
		warnSpy.mockRestore()
		errorSpy.mockRestore()
	})

	it("returns undefined and does not warn for empty or whitespace input", () => {
		expect(parseVertexJsonCredentials(undefined)).toBeUndefined()
		expect(parseVertexJsonCredentials("")).toBeUndefined()
		expect(parseVertexJsonCredentials("   ")).toBeUndefined()
		expect(warnSpy).not.toHaveBeenCalled()
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("keeps service account credentials and drops unrelated fields", () => {
		const credentials = { ...VALID_CREDS, project_id: "project", private_key_id: "key", quota_project_id: "quota" }
		const result = parseVertexJsonCredentials(JSON.stringify({ ...credentials, client_id: "unused" }))
		expect(result).toEqual(credentials)
		expect(warnSpy).not.toHaveBeenCalled()
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it.each([
		EXTERNAL_ACCOUNT_JSON,
		JSON.stringify({ type: "authorized_user" }),
		JSON.stringify({ type: "authorized_user", client_id: "id", client_secret: "secret", refresh_token: "token" }),
		JSON.stringify({ ...VALID_CREDS, type: "external_account" }),
		JSON.stringify({ ...VALID_CREDS, private_key: "" }),
		JSON.stringify({ ...VALID_CREDS, client_email: 42 }),
		"null",
		"[]",
	])("rejects unsupported credential JSON without logging input (case %#)", (input) => {
		expect(parseVertexJsonCredentials(input)).toBeUndefined()
		expect(warnSpy).toHaveBeenCalledTimes(1)
		expect(warnSpy.mock.calls[0][0]).toContain("Google Cloud Key File Path")
		expect(JSON.stringify(warnSpy.mock.calls)).not.toMatch(/secret|token|BEGIN PRIVATE KEY/)
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("normalizes an older service account without a type field", () => {
		expect(parseVertexJsonCredentials(JSON.stringify({ ...VALID_CREDS, type: undefined }))).toEqual(VALID_CREDS)
		expect(warnSpy).not.toHaveBeenCalled()
	})

	it.each([" ", "not-a-private-key"])("rejects an unusable signing key without logging it", (privateKey) => {
		expect(parseVertexJsonCredentials(JSON.stringify({ ...VALID_CREDS, private_key: privateKey }))).toBeUndefined()
		expect(warnSpy).toHaveBeenCalledTimes(1)
		if (privateKey.trim()) expect(warnSpy.mock.calls[0][0]).not.toContain(privateKey)
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it.each([
		["Windows backslash path", "C:\\Users\\test\\creds.json"],
		["Windows forward-slash path", "C:/Users/test/creds.json"],
		["POSIX absolute path", "/home/test/creds.json"],
		["POSIX home path", "~/creds.json"],
		["POSIX relative ./", "./creds.json"],
		["POSIX relative ../", "../secrets/creds.json"],
	])("warns and returns undefined for %s", (_label, input) => {
		const result = parseVertexJsonCredentials(input)
		expect(result).toBeUndefined()
		expect(warnSpy).toHaveBeenCalledTimes(1)
		const [message] = warnSpy.mock.calls[0]
		expect(message).toContain("Google Cloud Credentials")
		expect(message).toContain("Google Cloud Key File Path")
		expect(message).toContain("GOOGLE_APPLICATION_CREDENTIALS")
		// Generic "Error parsing JSON" must not fire for the path case.
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("trims surrounding whitespace before detecting path shape", () => {
		expect(parseVertexJsonCredentials("  /tmp/creds.json  ")).toBeUndefined()
		expect(warnSpy).toHaveBeenCalledTimes(1)
	})

	it("does not echo the user's path in the warning (no PII in extension logs)", () => {
		const sensitivePath = "/home/somerealuser/secrets/sa-key.json"
		parseVertexJsonCredentials(sensitivePath)
		expect(warnSpy).toHaveBeenCalledTimes(1)
		const [message] = warnSpy.mock.calls[0]
		// The warning must identify the field and the env var, but must not
		// interpolate the user's actual input — usernames and directory names
		// would leak into extension logs otherwise.
		expect(message).toContain("Google Cloud Credentials")
		expect(message).toContain("GOOGLE_APPLICATION_CREDENTIALS")
		expect(message).not.toContain(sensitivePath)
		expect(message).not.toContain("somerealuser")
	})

	it("falls back to the generic JSON parse error path for malformed but non-path input", () => {
		const result = parseVertexJsonCredentials("not-json-and-not-a-path")
		expect(result).toBeUndefined()
		expect(warnSpy).not.toHaveBeenCalled()
		expect(errorSpy).toHaveBeenCalledTimes(1)
		expect(errorSpy.mock.calls[0]).toEqual(["Error parsing JSON (Vertex credentials):"])
	})
})

it.each([
	["Gemini", GeminiHandler, googleGenAICtor],
	["Vertex Gemini", VertexHandler, googleGenAICtor],
	["Vertex Anthropic", AnthropicVertexHandler, googleAuthCtor],
] as const)("prefers valid inline credentials over a key file for %s", (_name, Handler, authCtor) => {
	authCtor.mockClear()
	new Handler({
		apiModelId: "test-model",
		vertexProjectId: "p",
		vertexRegion: "us-central1",
		vertexJsonCredentials: VALID_CREDS_JSON,
		vertexKeyFile: "configured-key-file.json",
	})
	expect(authCtor).toHaveBeenCalledTimes(1)
	const [args] = authCtor.mock.calls[0]
	const options = authCtor === googleGenAICtor ? args.googleAuthOptions : args
	expect(options.credentials).toEqual(VALID_CREDS)
	expect(options.keyFile).toBeUndefined()
})

it.each([
	["Gemini", GeminiHandler, googleGenAICtor],
	["Vertex Gemini", VertexHandler, googleGenAICtor],
	["Vertex Anthropic", AnthropicVertexHandler, googleAuthCtor],
] as const)("rejects inline external-account credentials before %s auth", (_name, Handler, authCtor) => {
	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
	authCtor.mockClear()
	try {
		new Handler({
			apiModelId: "test-model",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: EXTERNAL_ACCOUNT_JSON,
			vertexKeyFile: "configured-key-file.json",
		})

		expect(authCtor).toHaveBeenCalledTimes(1)
		const [args] = authCtor.mock.calls[0]
		const options = authCtor === googleGenAICtor ? args.googleAuthOptions : args
		expect(options.keyFile).toBe("configured-key-file.json")
		expect(options.credentials).toBeUndefined()
	} finally {
		warnSpy.mockRestore()
	}
})

it.each([
	["Gemini", GeminiHandler, googleGenAICtor],
	["Vertex Gemini", VertexHandler, googleGenAICtor],
	["Vertex Anthropic", AnthropicVertexHandler, googleAuthCtor],
] as const)("uses a configured key file after %s rejects an invalid inline key", (_name, Handler, authCtor) => {
	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
	authCtor.mockClear()
	try {
		new Handler({
			apiModelId: "test-model",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: JSON.stringify({ ...VALID_CREDS, private_key: "invalid-private-key" }),
			vertexKeyFile: "configured-key-file.json",
		})
		const [args] = authCtor.mock.calls[0]
		const options = authCtor === googleGenAICtor ? args.googleAuthOptions : args
		expect(options.keyFile).toBe("configured-key-file.json")
		expect(options.credentials).toBeUndefined()
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("configured key file"))
	} finally {
		warnSpy.mockRestore()
	}
})

it.each([
	["Gemini", GeminiHandler, googleGenAICtor, "Gemini API key"],
	["Vertex Gemini", VertexHandler, googleGenAICtor, "Application Default Credentials"],
	["Vertex Anthropic", AnthropicVertexHandler, googleAuthCtor, "Application Default Credentials"],
] as const)("reports the %s fallback after rejecting inline credentials", (_name, Handler, authCtor, fallback) => {
	const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
	authCtor.mockClear()
	try {
		new Handler({
			apiModelId: "test-model",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: EXTERNAL_ACCOUNT_JSON,
		})
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(fallback))
		if (authCtor === googleAuthCtor) {
			expect(authCtor).not.toHaveBeenCalled()
		} else {
			const [args] = authCtor.mock.calls[0]
			expect(args.googleAuthOptions).toBeUndefined()
			if (_name === "Gemini") expect(args.vertexai).toBe(false)
		}
	} finally {
		warnSpy.mockRestore()
	}
})

describe("GeminiHandler vertex credentials wiring", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>
	let errorSpy: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
		errorSpy = vi.spyOn(console, "error").mockImplementation(function () {})
		googleGenAICtor.mockClear()
	})

	afterEach(() => {
		warnSpy.mockRestore()
		errorSpy.mockRestore()
	})

	it.each([
		["Gemini", GeminiHandler],
		["Vertex Gemini", VertexHandler],
	] as const)("passes service account credentials from %s to GoogleGenAI", (_name, Handler) => {
		new Handler({
			apiModelId: "gemini-2.0-flash-001",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: VALID_CREDS_JSON,
		})

		expect(warnSpy).not.toHaveBeenCalled()
		expect(googleGenAICtor).toHaveBeenCalledTimes(1)
		const args = googleGenAICtor.mock.calls[0][0]
		expect(args.googleAuthOptions.credentials).toEqual(VALID_CREDS)
	})

	it("warns and falls through past the JSON branch when the field looks like a path", () => {
		new GeminiHandler({
			apiModelId: "gemini-2.0-flash-001",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: "C:\\Users\\dev\\sa.json",
			isVertex: true,
		})

		expect(warnSpy).toHaveBeenCalledTimes(2)
		expect(googleGenAICtor).toHaveBeenCalledTimes(1)
		const args = googleGenAICtor.mock.calls[0][0]
		expect(args.vertexai).toBe(true)
		// With only a path-shaped vertexJsonCredentials (no vertexKeyFile),
		// the ternary falls all the way through to the bare isVertex branch:
		// new GoogleGenAI({ vertexai: true, project, location }) — no
		// googleAuthOptions block.
		expect(args.googleAuthOptions).toBeUndefined()
		expect(args.vertexai).toBe(true)
		// Generic "Error parsing JSON" must not fire for the path case.
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("uses vertexKeyFile when vertexJsonCredentials is path-shaped AND vertexKeyFile is set", () => {
		new GeminiHandler({
			apiModelId: "gemini-2.0-flash-001",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: "C:\\Users\\dev\\sa.json",
			vertexKeyFile: "my-key-file.json",
			isVertex: true,
		})

		expect(googleGenAICtor).toHaveBeenCalledTimes(1)
		const args = googleGenAICtor.mock.calls[0][0]
		// The path-shaped input must not poison the JSON branch; the fallback
		// to the vertexKeyFile branch must take effect.
		expect(args.googleAuthOptions?.keyFile).toBe("my-key-file.json")
		expect(args.googleAuthOptions?.credentials).toBeUndefined()
		// The warning for the path-shaped input still fires.
		expect(warnSpy).toHaveBeenCalledTimes(2)
		// Generic "Error parsing JSON" must not fire for the path case.
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("does not warn or supply credentials when neither field is set", () => {
		new GeminiHandler({
			apiModelId: "gemini-2.0-flash-001",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			isVertex: true,
		})

		expect(warnSpy).not.toHaveBeenCalled()
		expect(googleGenAICtor).toHaveBeenCalledTimes(1)
		const args = googleGenAICtor.mock.calls[0][0]
		// In this branch the constructor builds GoogleGenAI without googleAuthOptions.
		expect(args.googleAuthOptions).toBeUndefined()
	})
})

describe("VertexHandler inherits the path-shape guard from GeminiHandler", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
		googleGenAICtor.mockClear()
	})

	afterEach(() => {
		warnSpy.mockRestore()
	})

	it("warns and falls through past the JSON branch when the field looks like a POSIX path", () => {
		new VertexHandler({
			apiModelId: "gemini-2.0-flash-001",
			vertexProjectId: "p",
			vertexRegion: "us-central1",
			vertexJsonCredentials: "/home/dev/sa.json",
		})

		expect(warnSpy).toHaveBeenCalledTimes(2)
		const args = googleGenAICtor.mock.calls[0][0]
		// VertexHandler extends GeminiHandler with isVertex:true. With only a
		// path-shaped vertexJsonCredentials, the ternary falls through to the
		// bare isVertex branch with no googleAuthOptions.
		expect(args.googleAuthOptions).toBeUndefined()
		expect(args.vertexai).toBe(true)
	})
})

describe("AnthropicVertexHandler vertex credentials wiring", () => {
	let warnSpy: ReturnType<typeof vi.spyOn>
	let errorSpy: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		warnSpy = vi.spyOn(console, "warn").mockImplementation(function () {})
		errorSpy = vi.spyOn(console, "error").mockImplementation(function () {})
		googleAuthCtor.mockClear()
	})

	afterEach(() => {
		warnSpy.mockRestore()
		errorSpy.mockRestore()
	})

	it("passes parsed JSON credentials through to GoogleAuth", () => {
		new AnthropicVertexHandler({
			apiModelId: "claude-3-5-sonnet-v2@20241022",
			vertexProjectId: "p",
			vertexRegion: "us-east5",
			vertexJsonCredentials: VALID_CREDS_JSON,
		})

		expect(warnSpy).not.toHaveBeenCalled()
		expect(googleAuthCtor).toHaveBeenCalledTimes(1)
		const args = googleAuthCtor.mock.calls[0][0]
		expect(args.credentials).toMatchObject({ type: "service_account" })
	})

	it("warns and skips the GoogleAuth construction when the field looks like a Windows path", () => {
		new AnthropicVertexHandler({
			apiModelId: "claude-3-5-sonnet-v2@20241022",
			vertexProjectId: "p",
			vertexRegion: "us-east5",
			vertexJsonCredentials: "C:\\Users\\dev\\sa.json",
		})

		expect(warnSpy).toHaveBeenCalledTimes(2)
		// With only a path-shaped vertexJsonCredentials (no vertexKeyFile),
		// every branch in the constructor falls through to the bare
		// `new AnthropicVertex({ projectId, region })` and GoogleAuth is
		// never instantiated.
		expect(googleAuthCtor).not.toHaveBeenCalled()
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("uses vertexKeyFile when vertexJsonCredentials is path-shaped AND vertexKeyFile is set", () => {
		new AnthropicVertexHandler({
			apiModelId: "claude-3-5-sonnet-v2@20241022",
			vertexProjectId: "p",
			vertexRegion: "us-east5",
			vertexJsonCredentials: "C:\\Users\\dev\\sa.json",
			vertexKeyFile: "my-key-file.json",
		})

		// The path-shaped input must not poison the JSON branch; the fallback
		// to the vertexKeyFile branch must take effect.
		expect(googleAuthCtor).toHaveBeenCalledTimes(1)
		const args = googleAuthCtor.mock.calls[0][0]
		expect(args.keyFile).toBe("my-key-file.json")
		expect(args.credentials).toBeUndefined()
		// The warning for the path-shaped input still fires.
		expect(warnSpy).toHaveBeenCalledTimes(2)
		// Generic "Error parsing JSON" must not fire for the path case.
		expect(errorSpy).not.toHaveBeenCalled()
	})

	it("does not invoke GoogleAuth when neither credentials nor keyFile is set", () => {
		new AnthropicVertexHandler({
			apiModelId: "claude-3-5-sonnet-v2@20241022",
			vertexProjectId: "p",
			vertexRegion: "us-east5",
		})

		expect(warnSpy).not.toHaveBeenCalled()
		expect(googleAuthCtor).not.toHaveBeenCalled()
	})
})
