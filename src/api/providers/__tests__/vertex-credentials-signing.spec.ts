import { generateKeyPairSync } from "node:crypto"

import { GoogleAuth, JWT } from "google-auth-library"

import { parseVertexJsonCredentials } from "../utils/vertex-credentials"

it("signs offline with an accepted service account key", async () => {
	const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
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
})
