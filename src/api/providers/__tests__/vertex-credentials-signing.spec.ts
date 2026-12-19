import { generateKeyPairSync, verify } from "node:crypto"

import { GoogleAuth, JWT } from "google-auth-library"
import { GoogleGenAI } from "@google/genai"

import { parseVertexJsonCredentials } from "../utils/vertex-credentials"

it("signs offline with an accepted service account key", async () => {
	const { privateKey: secretKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
	const privateKey = secretKey.export({
		type: "pkcs8",
		format: "pem",
	})
	const credentials = parseVertexJsonCredentials(
		JSON.stringify({
			type: "service_account",
			client_email: "test@example.iam.gserviceaccount.com",
			private_key: privateKey,
		}),
	)
	expect(credentials).toBeDefined()
	const auth = new GoogleAuth({
		credentials,
		scopes: ["https://www.googleapis.com/auth/cloud-platform"],
	})
	const client = await auth.getClient()
	expect(client).toBeInstanceOf(JWT)
	if (!(client instanceof JWT)) throw new Error("Expected a service-account JWT client")
	client.useJWTAccessWithScope = true
	const headers = await client.getRequestHeaders("https://example.test/")
	expect(headers.get("authorization")).toMatch(/^Bearer eyJ/)

	client.useJWTAccessWithScope = false
	const captured: { assertion: string | null } = { assertion: null }
	vi.spyOn(client.transporter, "request").mockImplementation(async (options) => {
		captured.assertion = new URLSearchParams(String(options?.data)).get("assertion")
		// The fake supplies only the token exchange fields read by GoogleAuth.
		return {
			data: { access_token: "offline-token", token_type: "Bearer", expires_in: 3600 },
		} as unknown as Awaited<ReturnType<typeof client.transporter.request>>
	})
	const tokens = await client.authorize()
	expect(tokens.access_token).toBe("offline-token")
	if (!captured.assertion) throw new Error("GoogleAuth did not sign an OAuth assertion")
	const [header, payload, signature] = captured.assertion.split(".")
	expect(
		verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url")),
	).toBe(true)
})

it("keeps the Gemini API-key fallback out of Vertex under an enterprise environment flag", () => {
	vi.stubEnv("GOOGLE_GENAI_USE_ENTERPRISE", "true")
	try {
		const client = new GoogleGenAI({ apiKey: "dummy-key", vertexai: false })
		expect(client.vertexai).toBe(false)
	} finally {
		vi.unstubAllEnvs()
	}
})
