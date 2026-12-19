import { describe, it, expect, vi } from "vitest";
import { fetchSafeUrl, htmlToReadableText, validateSafeUrl } from "../ssrfGuard";
import { executeFetchUrl } from "../../../core/tools/FetchUrlTool";
import { executeWebSearch, parseDuckDuckGoHtmlResults } from "../../../core/tools/WebSearchTool";
const publicDns = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
describe("ssrfGuard + web tools", () => {
    describe("validateSafeUrl (strict headless mode)", () => {
        it("allows public https URLs resolving to public IPs", async () => {
            const u = await validateSafeUrl("https://example.com/docs", { dnsLookup: publicDns });
            expect(u.hostname).toBe("example.com");
        });
        it("blocks localhost, .internal, credentials, and private/metadata IPs", async () => {
            await expect(validateSafeUrl("http://localhost:3000", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://api.internal/health", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("https://user:pass@example.com", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://127.0.0.1:8080", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://10.0.0.5/secret", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://192.168.1.1/", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://169.254.169.254/latest", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("http://[::1]/", { dnsLookup: publicDns })).rejects.toThrow(/blocked/i);
            await expect(validateSafeUrl("file:///etc/passwd", { dnsLookup: publicDns })).rejects.toThrow(/protocol/i);
        });
        it("blocks DNS rebinding to RFC1918/loopback IPs", async () => {
            await expect(validateSafeUrl("https://rebind.example.com/", {
                dnsLookup: async () => [{ address: "10.1.2.3", family: 4 }],
            })).rejects.toThrow(/blocked/i);
        });
        it("retries transient EAI_AGAIN DNS errors and falls back to IPv4 resolution", async () => {
            const eaiAgain = Object.assign(new Error("getaddrinfo EAI_AGAIN raw.githubusercontent.com"), {
                code: "EAI_AGAIN",
            });
            const flakyDns = vi
                .fn()
                .mockRejectedValueOnce(eaiAgain)
                .mockResolvedValueOnce([{ address: "185.199.108.133", family: 4 }]);
            const url = await validateSafeUrl("https://raw.githubusercontent.com/org/repo/main/README.md", {
                dnsLookup: flakyDns,
            });
            expect(url.hostname).toBe("raw.githubusercontent.com");
            expect(flakyDns).toHaveBeenCalledTimes(2);
            // Default lookup fallback path: lookup fails with EAI_AGAIN, resolve4 returns public IP.
            const dnsMod = (await import("node:dns/promises")).default;
            const lookupSpy = vi.spyOn(dnsMod, "lookup").mockRejectedValue(eaiAgain);
            const resolve4Spy = vi.spyOn(dnsMod, "resolve4").mockResolvedValue(["185.199.108.133"]);
            try {
                const fallbackUrl = await validateSafeUrl("https://raw.githubusercontent.com/org/repo/main/file.ts");
                expect(fallbackUrl.hostname).toBe("raw.githubusercontent.com");
                expect(resolve4Spy).toHaveBeenCalledWith("raw.githubusercontent.com");
            }
            finally {
                lookupSpy.mockRestore();
                resolve4Spy.mockRestore();
            }
        });
    });
    describe("fetchSafeUrl redirect protection", () => {
        it("rejects redirects targeting internal/loopback hosts", async () => {
            const mockFetch = vi.fn(async () => {
                return new Response(null, {
                    status: 302,
                    headers: { location: "http://127.0.0.1:9000/admin" },
                });
            });
            await expect(fetchSafeUrl("https://example.com/start", {
                dnsLookup: publicDns,
                fetchFn: mockFetch,
            })).rejects.toThrow(/blocked/i);
            expect(mockFetch).toHaveBeenCalledTimes(1);
        });
        it("extracts readable text from HTML while stripping scripts/styles", async () => {
            const html = "<html><head><title>Test Doc</title><style>.x{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>Read <a href='https://example.com/guide'>Guide</a> &amp; test.</p></body></html>";
            const text = htmlToReadableText(html);
            expect(text).not.toContain("alert(1)");
            expect(text).not.toContain("color:red");
            expect(text).toContain("Hello");
            expect(text).toContain("Guide (https://example.com/guide)");
            expect(text).toContain("& test.");
            const mockFetch = vi.fn(async () => new Response(html, {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            }));
            const originalLookup = (await import("node:dns/promises")).default;
            vi.spyOn(originalLookup, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
            const res = await executeFetchUrl("https://example.com/page", {
                fetchFn: mockFetch,
                maxChars: 500,
            });
            expect(res.title).toBe("Test Doc");
            expect(res.content).toContain("Hello");
            vi.restoreAllMocks();
        });
    });
    describe("WebSearchTool helpers", () => {
        it("parses DuckDuckGo HTML snippets and unwraps uddg redirect URLs", () => {
            const sampleHtml = `
				<div class="result">
					<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fvitel.dev%2Fguide">Vite Guide &amp; Docs</a>
					<a class="result__snippet">Fast frontend build tool.</a>
				</div>
				<div class="result">
					<a class="result__a" href="https://vitest.dev/">Vitest</a>
					<div class="result__snippet">Next gen testing framework.</div>
				</div>
			`;
            const parsed = parseDuckDuckGoHtmlResults(sampleHtml, 5);
            expect(parsed).toEqual([
                { title: "Vite Guide & Docs", url: "https://vitel.dev/guide", snippet: "Fast frontend build tool." },
                { title: "Vitest", url: "https://vitest.dev/", snippet: "Next gen testing framework." },
            ]);
        });
        it("supports Tavily and falls back to DDG when API key missing", async () => {
            const originalLookup = (await import("node:dns/promises")).default;
            vi.spyOn(originalLookup, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
            const tavilyFetch = vi.fn(async () => new Response(JSON.stringify({
                results: [{ title: "T1", url: "https://t.example.com", content: "snippet 1" }],
            }), { status: 200, headers: { "content-type": "application/json" } }));
            const tRes = await executeWebSearch("test", {
                provider: "tavily",
                apiKey: "tvly-key",
                fetchFn: tavilyFetch,
            });
            expect(tRes.provider).toBe("tavily");
            expect(tRes.results[0].url).toBe("https://t.example.com");
            const ddgFetch = vi.fn(async () => new Response(`<a class="result__a" href="https://example.org/a">Fallback Result</a><a class="result__snippet">From DDG</a>`, { status: 200, headers: { "content-type": "text/html" } }));
            const fallbackRes = await executeWebSearch("test", {
                provider: "brave",
                apiKey: "",
                fetchFn: ddgFetch,
            });
            expect(fallbackRes.provider).toBe("duckduckgo");
            expect(fallbackRes.note).toMatch(/fell back to DuckDuckGo/i);
            expect(fallbackRes.results).toHaveLength(1);
            vi.restoreAllMocks();
        });
    });
});
//# sourceMappingURL=ssrfGuard.spec.js.map