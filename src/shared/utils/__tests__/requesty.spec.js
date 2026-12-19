import { toRequestyServiceUrl, InvalidRequestyUrlError } from "../requesty";
describe("toRequestyServiceUrl", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // Mock console.warn to avoid noise in test output
        vi.spyOn(console, "warn").mockImplementation(function () { });
    });
    describe("with default parameters", () => {
        it("should return default router URL when no baseUrl provided", () => {
            const result = toRequestyServiceUrl();
            expect(result).toBe("https://router.requesty.ai/v1");
        });
        it("should return default router URL when baseUrl is undefined", () => {
            const result = toRequestyServiceUrl(undefined);
            expect(result).toBe("https://router.requesty.ai/v1");
        });
        it("should return default router URL when baseUrl is empty string", () => {
            const result = toRequestyServiceUrl("");
            expect(result).toBe("https://router.requesty.ai/v1");
        });
    });
    describe("with custom baseUrl", () => {
        it("should use custom baseUrl for router service", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai/v1");
            expect(result).toBe("https://custom.requesty.ai/v1");
        });
        it("should handle baseUrl with trailing slash", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai/v1/");
            expect(result).toBe("https://custom.requesty.ai/v1/");
        });
        it("should handle baseUrl without path", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai");
            expect(result).toBe("https://custom.requesty.ai/");
        });
        it("should handle localhost URLs", () => {
            const result = toRequestyServiceUrl("http://localhost:8080/v1");
            expect(result).toBe("http://localhost:8080/v1");
        });
        it("should handle URLs with ports", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai:3000/v1");
            expect(result).toBe("https://custom.requesty.ai:3000/v1");
        });
    });
    describe("with different service types", () => {
        it("should return router URL for router service", () => {
            const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "router");
            expect(result).toBe("https://router.requesty.ai/v1");
        });
        it("should replace router with app and remove v1 for app service", () => {
            const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "app");
            expect(result).toBe("https://app.requesty.ai/");
        });
        it("should replace router with api and remove v1 for api service", () => {
            const result = toRequestyServiceUrl("https://router.requesty.ai/v1", "api");
            expect(result).toBe("https://api.requesty.ai/");
        });
        it.each([
            ["https://router.custom.example/v1", "app", "https://router.custom.example/"],
            ["https://router.router-custom.example/v1", "api", "https://router.router-custom.example/"],
            ["https://router.requesty.ai:8443/v1", "api", "https://router.requesty.ai:8443/"],
            ["http://router.requesty.ai/v1", "app", "http://router.requesty.ai/"],
        ])("preserves the custom origin of %s for the %s service", (baseUrl, service, expected) => {
            expect(toRequestyServiceUrl(baseUrl, service)).toBe(expected);
        });
    });
    it.each(["http", "https"].flatMap((protocol) => [
        "router.custom.example",
        "custom.example",
        "router.requesty.ai.evil.example",
        "evil-router.requesty.ai",
    ].flatMap((host) => ["", ":8443"].map((port) => `${protocol}://${host}${port}/v1?mode=private`))))("preserves custom origin for every service: %s", (baseUrl) => {
        for (const service of ["router", "api", "app"]) {
            expect(new URL(toRequestyServiceUrl(baseUrl, service)).origin).toBe(new URL(baseUrl).origin);
        }
    });
    describe("invalid custom URLs", () => {
        it.each([
            "not-a-valid-url",
            "https://custom.example:bad/v1",
            "//custom.example/v1",
            "ftp://custom.example/v1",
            "https://user:secret@custom.example/v1",
            "https://:secret@custom.example/v1",
            "https://username-only@custom.example/v1",
            "https://user:secret@custom.example:bad/v1",
            "https://user:secret@/v1",
        ])("rejects %s for every service", (baseUrl) => {
            for (const service of ["router", "api", "app"]) {
                let result;
                try {
                    result = toRequestyServiceUrl(baseUrl, service);
                }
                catch (error) {
                    result = error;
                }
                expect(result).toBeInstanceOf(InvalidRequestyUrlError);
                expect(result).toHaveProperty("message", "Invalid Requesty base URL setting");
            }
            expect(console.warn).not.toHaveBeenCalled();
        });
        it("rejects an invalid persisted type", () => {
            // Persisted data can predate the string schema.
            expect(() => toRequestyServiceUrl(123)).toThrowError(new InvalidRequestyUrlError());
        });
        it.each([null, undefined, "", "  "])("defaults when the custom URL is absent: %s", (baseUrl) => {
            expect(toRequestyServiceUrl(baseUrl)).toBe("https://router.requesty.ai/v1");
        });
    });
    describe("edge cases", () => {
        it("should preserve query parameters", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai/v1?key=value");
            expect(result).toBe("https://custom.requesty.ai/v1?key=value");
        });
        it("should preserve URL fragments", () => {
            const result = toRequestyServiceUrl("https://custom.requesty.ai/v1#section");
            expect(result).toBe("https://custom.requesty.ai/v1#section");
        });
    });
});
//# sourceMappingURL=requesty.spec.js.map