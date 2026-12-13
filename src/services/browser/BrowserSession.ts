import dns from "node:dns/promises"
import fs from "node:fs"
import net from "node:net"
import type * as playwright from "playwright-core"

export interface BrowserActionResult {
	screenshot?: string
	logs?: string
	currentUrl?: string
	currentMousePosition?: string
}

export interface BrowserLaunchOptions {
	headless?: boolean
	useSystemChrome?: boolean
	viewportSize?: string
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 }
const NAVIGATION_SETTLE_MS = 250
const ACTION_SETTLE_MS = 150
const NAVIGATION_TIMEOUT_MS = 20_000
const MAX_WAIT_MS = 10_000
const MIN_WAIT_MS = 100
const SCREENSHOT_JPEG_QUALITY = 70

const ALLOWED_NAMED_KEYS = new Set([
	"Enter",
	"Tab",
	"Escape",
	"Backspace",
	"Delete",
	"Insert",
	"Space",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
	"CapsLock",
	"F1",
	"F2",
	"F3",
	"F4",
	"F5",
	"F6",
	"F7",
	"F8",
	"F9",
	"F10",
	"F11",
	"F12",
])

const ALLOWED_MODIFIERS = new Set(["Control", "ControlOrMeta", "Meta", "Alt", "Shift"])

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data"])

const SYSTEM_CHROME_PATHS: Partial<Record<NodeJS.Platform, string[]>> = {
	linux: [
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
	],
	darwin: [
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
	],
	win32: [
		"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
		"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
	],
}

export function parseViewportSize(raw?: string): { width: number; height: number } {
	if (!raw) {
		return DEFAULT_VIEWPORT
	}
	const match = raw.trim().match(/^(\d{3,4})x(\d{3,4})$/i)
	if (!match) {
		return DEFAULT_VIEWPORT
	}
	const width = Math.min(2560, Math.max(320, Number(match[1])))
	const height = Math.min(1600, Math.max(240, Number(match[2])))
	return { width, height }
}

function findSystemChromePath(): string | undefined {
	const candidates = SYSTEM_CHROME_PATHS[process.platform] ?? []
	return candidates.find((candidate) => fs.existsSync(candidate))
}

function isBlockedIpAddress(ip: string): boolean {
	const lower = ip.toLowerCase()
	if (lower.startsWith("::ffff:")) {
		const mapped = lower.slice(7)
		if (net.isIPv4(mapped)) {
			return isBlockedIpAddress(mapped)
		}
		const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
		if (hexMatch) {
			const hi = Number.parseInt(hexMatch[1], 16)
			const lo = Number.parseInt(hexMatch[2], 16)
			return isBlockedIpAddress(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
		}
	}
	if (net.isIPv4(lower)) {
		const octets = lower.split(".").map(Number)
		const [a, b] = octets
		// Block 0.0.0.0/8 and link-local / cloud metadata 169.254.0.0/16. Loopback 127.0.0.0/8 stays allowed for local dev servers.
		return a === 0 || (a === 169 && b === 254)
	}
	if (net.isIPv6(lower)) {
		// Block unspecified ::, IPv6 link-local fe80::/10, and AWS IPv6 metadata fd00:ec2::254.
		if (lower === "::" || lower.startsWith("fd00:ec2::254")) {
			return true
		}
		const firstGroup = lower.split(":")[0]
		if (firstGroup) {
			const firstHextet = Number.parseInt(firstGroup, 16)
			if (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) {
				return true
			}
		}
	}
	return false
}

export async function validateNavigationUrl(url: string): Promise<URL> {
	let parsedUrl: URL
	try {
		parsedUrl = new URL(url)
	} catch {
		throw new Error(`Invalid URL '${url}'. Include protocol, e.g. 'http://localhost:3000'.`)
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
		throw new Error(`Unsupported URL protocol '${parsedUrl.protocol}'. Only http:// and https:// are allowed.`)
	}

	const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase()
	if (!rawHost) {
		throw new Error(`Invalid URL '${url}': missing hostname.`)
	}
	if (BLOCKED_METADATA_HOSTS.has(rawHost)) {
		throw new Error(`Navigation to cloud metadata host '${rawHost}' is blocked for security.`)
	}

	if (net.isIP(rawHost)) {
		if (isBlockedIpAddress(rawHost)) {
			throw new Error(`Navigation to restricted IP address '${rawHost}' is blocked for security.`)
		}
		return parsedUrl
	}

	if (rawHost !== "localhost") {
		try {
			const resolved = await dns.lookup(rawHost, { all: true })
			if (resolved.some((entry) => isBlockedIpAddress(entry.address))) {
				throw new Error(`Navigation to '${rawHost}' resolved to a blocked link-local or unspecified address.`)
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes("blocked")) {
				throw error
			}
			// DNS resolution failures are left to Chromium's own navigation error reporting.
		}
	}

	return parsedUrl
}

export function validatePressKey(key: string): string {
	const trimmed = key.trim()
	if (!trimmed) {
		throw new Error("Missing key name for 'press_key'. Examples: Enter, Tab, Escape, ArrowDown, Control+a.")
	}
	const parts = trimmed.split("+").map((p) => p.trim())
	const keyPart = parts.pop()!
	for (const mod of parts) {
		if (!ALLOWED_MODIFIERS.has(mod)) {
			throw new Error(
				`Unsupported modifier '${mod}' in key '${key}'. Allowed modifiers: ${Array.from(ALLOWED_MODIFIERS).join(", ")}.`,
			)
		}
	}
	if (keyPart.length !== 1 && !ALLOWED_NAMED_KEYS.has(keyPart)) {
		throw new Error(
			`Unsupported key '${key}'. Use a single character or a named key such as Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, F1-F12.`,
		)
	}
	return parts.length > 0 ? `${parts.join("+")}+${keyPart}` : keyPart
}

/**
 * Manages a Playwright Chromium/Chrome browser lifecycle for a single task.
 * Launches system Chrome/Chromium when preferred and falls back gracefully
 * with actionable guidance if no browser binary is installed.
 */
export class BrowserSession {
	private browser?: playwright.Browser
	private context?: playwright.BrowserContext
	private page?: playwright.Page
	private viewport = DEFAULT_VIEWPORT
	private currentMousePosition?: string
	private consoleLogs: string[] = []

	async launchBrowser(options: BrowserLaunchOptions = {}): Promise<void> {
		if (this.browser) {
			await this.closeBrowser()
		}

		let chromium: (typeof playwright)["chromium"]
		try {
			const pw = await import("playwright-core")
			chromium = pw.chromium
		} catch (error) {
			throw new Error(
				`Failed to load playwright-core runtime: ${error instanceof Error ? error.message : String(error)}`,
			)
		}

		const headless = options.headless ?? false
		const useSystemChrome = options.useSystemChrome ?? true
		this.viewport = parseViewportSize(options.viewportSize)
		this.consoleLogs = []
		this.currentMousePosition = undefined

		const sandboxedOptions: playwright.LaunchOptions = {
			headless,
			args: ["--disable-dev-shm-usage", `--window-size=${this.viewport.width},${this.viewport.height}`],
		}
		const unsandboxedOptions: playwright.LaunchOptions = {
			headless,
			args: [
				"--no-sandbox",
				"--disable-dev-shm-usage",
				`--window-size=${this.viewport.width},${this.viewport.height}`,
			],
		}

		const tryLaunch = async (extra: Partial<playwright.LaunchOptions>): Promise<playwright.Browser | undefined> => {
			try {
				return await chromium.launch({ ...sandboxedOptions, ...extra })
			} catch {
				try {
					return await chromium.launch({ ...unsandboxedOptions, ...extra })
				} catch {
					return undefined
				}
			}
		}

		if (useSystemChrome) {
			const systemChromePath = findSystemChromePath()
			if (systemChromePath) {
				this.browser = await tryLaunch({ executablePath: systemChromePath })
			}
			if (!this.browser) {
				this.browser = await tryLaunch({ channel: "chrome" })
			}
		}

		if (!this.browser) {
			this.browser = await tryLaunch({})
		}

		if (!this.browser) {
			throw new Error(
				"Could not launch Chrome or Chromium. Install Google Chrome / Chromium on your system, or disable 'Prefer system Chrome' after installing Playwright Chromium.",
			)
		}

		this.context = await this.browser.newContext({ viewport: this.viewport })
		this.page = await this.context.newPage()
		this.page.on("console", (msg) => {
			if (this.consoleLogs.length < 50) {
				this.consoleLogs.push(`[console.${msg.type()}] ${msg.text()}`)
			}
		})
		this.page.on("pageerror", (error) => {
			if (this.consoleLogs.length < 50) {
				this.consoleLogs.push(`[pageerror] ${error.message}`)
			}
		})
	}

	async navigateToUrl(url: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		const parsedUrl = await validateNavigationUrl(url)

		await page.goto(parsedUrl.toString(), {
			waitUntil: "domcontentloaded",
			timeout: NAVIGATION_TIMEOUT_MS,
		})
		await this.assertCurrentUrlSafe(page)
		await this.waitAfterNavigation(page)
		return this.captureState()
	}

	async click(coordinate: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		const { x, y } = this.parseCoordinateInViewport(coordinate)
		this.currentMousePosition = `${x},${y}`
		await page.mouse.click(x, y)
		await this.waitAfterInteraction(page)
		await this.assertCurrentUrlSafe(page)
		return this.captureState()
	}

	async hover(coordinate: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		const { x, y } = this.parseCoordinateInViewport(coordinate)
		this.currentMousePosition = `${x},${y}`
		await page.mouse.move(x, y)
		await page.waitForTimeout(ACTION_SETTLE_MS)
		return this.captureState()
	}

	async type(text: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		await page.keyboard.type(text)
		await page.waitForTimeout(ACTION_SETTLE_MS)
		return this.captureState()
	}

	async fill(text: string, coordinate?: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		if (coordinate) {
			const { x, y } = this.parseCoordinateInViewport(coordinate)
			this.currentMousePosition = `${x},${y}`
			await page.mouse.click(x, y)
		}
		await page.keyboard.press("ControlOrMeta+a")
		await page.keyboard.press("Backspace")
		if (text.length > 0) {
			await page.keyboard.type(text)
		}
		await page.waitForTimeout(ACTION_SETTLE_MS)
		return this.captureState()
	}

	async pressKey(key: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		const validatedKey = validatePressKey(key)
		await page.keyboard.press(validatedKey)
		await this.waitAfterInteraction(page)
		await this.assertCurrentUrlSafe(page)
		return this.captureState()
	}

	async wait(durationMsRaw?: string): Promise<BrowserActionResult> {
		const page = this.requirePage()
		let durationMs = 1000
		if (durationMsRaw !== undefined && durationMsRaw.trim() !== "") {
			const parsed = Number(durationMsRaw.trim())
			if (!Number.isFinite(parsed) || parsed <= 0) {
				throw new Error(`Invalid wait duration '${durationMsRaw}'. Expected milliseconds (100-10000).`)
			}
			durationMs = Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.round(parsed)))
		}
		await page.waitForTimeout(durationMs)
		return this.captureState()
	}

	async scrollDown(): Promise<BrowserActionResult> {
		const page = this.requirePage()
		await page.mouse.wheel(0, Math.round(this.viewport.height * 0.75))
		await page.waitForTimeout(ACTION_SETTLE_MS)
		return this.captureState()
	}

	async scrollUp(): Promise<BrowserActionResult> {
		const page = this.requirePage()
		await page.mouse.wheel(0, -Math.round(this.viewport.height * 0.75))
		await page.waitForTimeout(ACTION_SETTLE_MS)
		return this.captureState()
	}

	async closeBrowser(): Promise<BrowserActionResult> {
		const currentUrl = this.page && !this.page.isClosed() ? this.page.url() : undefined
		const logs = this.consoleLogs.splice(0).join("\n")
		try {
			await this.page?.close().catch(() => undefined)
			await this.context?.close().catch(() => undefined)
			await this.browser?.close().catch(() => undefined)
		} finally {
			this.page = undefined
			this.context = undefined
			this.browser = undefined
			this.currentMousePosition = undefined
		}
		return {
			currentUrl,
			logs: logs || undefined,
		}
	}

	private parseCoordinateInViewport(coordinate?: string): { x: number; y: number } {
		if (!coordinate) {
			throw new Error("Missing required 'coordinate' parameter (expected 'x,y').")
		}
		const parts = coordinate.split(",").map((part) => Number(part.trim()))
		if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
			throw new Error(`Invalid coordinate '${coordinate}'. Expected format 'x,y', e.g. '450,300'.`)
		}
		const x = Math.round(parts[0])
		const y = Math.round(parts[1])
		if (x < 0 || x >= this.viewport.width || y < 0 || y >= this.viewport.height) {
			throw new Error(
				`Coordinate '${x},${y}' is outside the current viewport (${this.viewport.width}x${this.viewport.height}). Use x in [0, ${this.viewport.width - 1}] and y in [0, ${this.viewport.height - 1}].`,
			)
		}
		return { x, y }
	}

	private async assertCurrentUrlSafe(page: playwright.Page): Promise<void> {
		const currentUrl = page.url()
		if (currentUrl && currentUrl !== "about:blank") {
			try {
				const parsed = new URL(currentUrl)
				if (parsed.protocol === "http:" || parsed.protocol === "https:") {
					await validateNavigationUrl(currentUrl)
				}
			} catch (error) {
				await this.closeBrowser()
				throw error
			}
		}
	}

	private requirePage(): playwright.Page {
		if (!this.page || this.page.isClosed()) {
			throw new Error("Browser session is not active. Call browser_action with action='launch' first.")
		}
		return this.page
	}

	private async waitAfterNavigation(page: playwright.Page): Promise<void> {
		await page.waitForLoadState("load", { timeout: 600 }).catch(() => undefined)
		await page.waitForTimeout(NAVIGATION_SETTLE_MS)
	}

	private async waitAfterInteraction(page: playwright.Page): Promise<void> {
		await page.waitForLoadState("domcontentloaded", { timeout: 350 }).catch(() => undefined)
		await page.waitForTimeout(ACTION_SETTLE_MS)
	}

	private async captureState(): Promise<BrowserActionResult> {
		const page = this.requirePage()
		const buffer = await page.screenshot({ type: "jpeg", quality: SCREENSHOT_JPEG_QUALITY })
		const screenshot = `data:image/jpeg;base64,${buffer.toString("base64")}`
		const logs = this.consoleLogs.splice(0).join("\n")
		return {
			screenshot,
			logs: logs || undefined,
			currentUrl: page.url(),
			currentMousePosition: this.currentMousePosition,
		}
	}
}
