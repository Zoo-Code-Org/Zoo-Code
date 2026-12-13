import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"

import { expect, test } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"

import { getHMRHtml } from "../../../src/core/webview/getHMRHtml"

const root = path.resolve(import.meta.dirname, "../..")
const portFile = path.resolve(root, "../.vite-port")
const entryId = path.join(root, "src/index.tsx")
let server: ViteDevServer
let cacheDir: string
let previousPort: Buffer | undefined
let port: string
let documentServer: Server
let webviewOrigin: string
let documentHtml = ""

test.beforeAll(async () => {
	previousPort = await readFile(portFile).catch(() => undefined)
	cacheDir = await mkdtemp(path.join(tmpdir(), "zoo-debug-assets-"))
	server = await createServer({
		configFile: path.join(root, "vite.config.ts"),
		root,
		envDir: false,
		cacheDir,
		server: { port: 0 },
		plugins: [
			{
				name: "debug-artwork-test-entry",
				enforce: "pre",
				load: (id) =>
					id === entryId
						? `
				import React from "react"
				import { createRoot } from "react-dom/client"
				import { ReasoningEffortIcon } from "/src/components/chat/ReasoningEffortIcon.tsx"
				function Row({ value, id }) {
					const ref = React.useRef(null)
					return <button ref={ref} data-testid={id}><ReasoningEffortIcon value={value} label={value} size={24} hoverTargetRef={ref} /></button>
				}
				createRoot(document.getElementById("root")).render(<>
					<Row value="default" id="toolbar" />
					{["default", "low", "medium", "high", "xhigh", "max"].map(value => <Row key={value} value={value} id={value} />)}
				</>)
			`
						: undefined,
			},
		],
	})
	await server.listen()
	const address = server.httpServer?.address()
	if (!address || typeof address === "string") throw new Error("Vite did not bind a TCP port")
	port = String(address.port)
	documentServer = createHttpServer((request, response) => {
		const document = request.url === "/"
		response.writeHead(document || request.url?.endsWith(".css") ? 200 : 404, {
			"Content-Type": document ? "text/html" : "text/css",
		})
		response.end(document ? documentHtml : "")
	})
	await new Promise<void>((resolve) => documentServer.listen(0, "127.0.0.1", resolve))
	const documentAddress = documentServer.address()
	if (!documentAddress || typeof documentAddress === "string") throw new Error("Document server did not bind")
	webviewOrigin = `http://127.0.0.1:${documentAddress.port}`
})

test.afterAll(async () => {
	await server?.close()
	if (documentServer)
		await new Promise<void>((resolve, reject) =>
			documentServer.close((error) => (error ? reject(error) : resolve())),
		)
	if (previousPort) await writeFile(portFile, previousPort)
	else await rm(portFile, { force: true })
	if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

test("loads debug PNGs and hover GIFs across the webview/Vite origin and CSP boundary", async ({ page }, testInfo) => {
	const origin = `http://127.0.0.1:${port}`
	const violations: string[] = []
	page.on("console", (message) => {
		if (message.type() === "error") violations.push(message.text())
	})
	page.on("pageerror", (error) => violations.push(error.message))
	const html = getHMRHtml({
		localPort: port,
		webviewCspSource: webviewOrigin,
		nonce: "debug-artwork-test-nonce",
		stylesUri: `${webviewOrigin}/index.css`,
		codiconsUri: `${webviewOrigin}/codicon.css`,
		imagesUri: `${webviewOrigin}/images`,
		audioUri: `${webviewOrigin}/audio`,
		materialIconsUri: `${webviewOrigin}/icons`,
	})
	documentHtml = html
	try {
		await page.goto(webviewOrigin)
		const images = page.locator("#root img")
		await expect(images).toHaveCount(7)
		await expect
			.poll(() =>
				images.evaluateAll((elements) =>
					elements.map((image) => {
						if (!(image instanceof HTMLImageElement)) throw new Error("Expected an image")
						return { origin: new URL(image.src).origin, width: image.naturalWidth }
					}),
				),
			)
			.toEqual(Array.from({ length: 7 }, () => ({ origin, width: 128 })))
		for (const value of ["low", "medium", "high", "xhigh", "max"]) {
			const row = page.getByTestId(value)
			await row.hover()
			await expect(row.locator("img")).toHaveAttribute("src", /\.gif$/)
			await expect
				.poll(() =>
					row
						.locator("img")
						.evaluate((image) => (image instanceof HTMLImageElement ? image.naturalWidth : 0)),
				)
				.toBe(128)
			await page.getByTestId("toolbar").hover()
			await expect(page.getByTestId("toolbar").locator("img")).toHaveAttribute("src", /brain\.png$/)
			await expect(row.locator("img")).toHaveAttribute("src", /\.png$/)
		}
		expect(violations).toEqual([])
		// A different HTTP origin must remain blocked, even in development.
		const blocked = await page.evaluate(
			() =>
				new Promise<string>((resolve) => {
					document.addEventListener("securitypolicyviolation", (event) => resolve(event.blockedURI), {
						once: true,
					})
					const image = new Image()
					image.src = "http://127.0.0.1:65534/not-allowed.png"
				}),
		)
		expect(blocked).toBe("http://127.0.0.1:65534/not-allowed.png")
	} finally {
		await testInfo.attach("debug-asset-boundary", {
			body: JSON.stringify(
				{
					html,
					violations,
					images: await page
						.locator("#root img")
						.evaluateAll((elements) =>
							elements.map((image) =>
								image instanceof HTMLImageElement
									? { src: image.src, width: image.naturalWidth }
									: null,
							),
						),
				},
				null,
				2,
			),
			contentType: "application/json",
		})
	}
})
