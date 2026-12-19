import * as vscode from "vscode";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
vi.mock("@smithy/node-http-handler", () => ({
    NodeHttpHandler: vi.fn().mockImplementation(function (options) {
        return {
            options,
            handle: vi.fn(),
            updateHttpClientConfig: vi.fn(),
            httpHandlerConfigs: vi.fn().mockReturnValue({}),
            destroy: vi.fn(),
        };
    }),
}));
vi.mock("http-proxy-agent", () => ({ HttpProxyAgent: vi.fn() }));
vi.mock("https-proxy-agent", () => ({ HttpsProxyAgent: vi.fn() }));
// Mock vscode
vi.mock("vscode", () => ({
    workspace: {
        getConfiguration: vi.fn(),
    },
}));
import { getSystemProxyUrl, createProxyRoutingRequestHandler } from "../networkProxy";
import { makeWorkspaceConfiguration } from "../../test-utils/vscode";
describe("networkProxy", () => {
    const mockConfig = makeWorkspaceConfiguration();
    beforeEach(() => {
        vi.mocked(vscode.workspace.getConfiguration).mockReturnValue(mockConfig);
    });
    describe("getSystemProxyUrl", () => {
        beforeEach(() => {
            vi.clearAllMocks();
            // Clear all proxy env vars and VS Code setting before each test
            delete process.env.HTTPS_PROXY;
            delete process.env.https_proxy;
            delete process.env.HTTP_PROXY;
            delete process.env.http_proxy;
            delete process.env.NO_PROXY;
            delete process.env.no_proxy;
            vi.mocked(mockConfig.get).mockReturnValue(undefined);
        });
        it("should return proxy from HTTPS_PROXY env var", () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            const result = getSystemProxyUrl();
            expect(result).toBe("http://proxy.corp:3128");
        });
        it("should return proxy from https_proxy env var when HTTPS_PROXY not set", () => {
            process.env.https_proxy = "http://proxy.corp:3128";
            const result = getSystemProxyUrl();
            expect(result).toBe("http://proxy.corp:3128");
        });
        it("should return proxy from HTTP_PROXY env var as fallback", () => {
            process.env.HTTP_PROXY = "http://proxy.corp:8080";
            const result = getSystemProxyUrl();
            expect(result).toBe("http://proxy.corp:8080");
        });
        it("should return trimmed proxy from VS Code setting", () => {
            vi.mocked(mockConfig.get).mockImplementation((key) => {
                if (key === "proxy")
                    return "  http://proxy.corp:3128  ";
                return "";
            });
            const result = getSystemProxyUrl();
            expect(result).toBe("http://proxy.corp:3128");
        });
        it("should return undefined when no proxy configured", () => {
            vi.mocked(mockConfig.get).mockReturnValue(undefined);
            const result = getSystemProxyUrl();
            expect(result).toBeUndefined();
        });
        it("should handle VS Code API errors gracefully", () => {
            vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => {
                throw new Error("VS Code API unavailable");
            });
            const result = getSystemProxyUrl();
            expect(result).toBeUndefined();
        });
        it("should not return empty string proxy", () => {
            vi.mocked(mockConfig.get).mockReturnValue("");
            const result = getSystemProxyUrl();
            expect(result).toBeUndefined();
        });
        it("should prioritize env vars over VS Code settings", () => {
            process.env.HTTPS_PROXY = "http://env-proxy:3128";
            vi.mocked(mockConfig.get).mockReturnValue("http://vscode-proxy:8080");
            const result = getSystemProxyUrl();
            expect(result).toBe("http://env-proxy:3128");
        });
        it("should trim whitespace from env var proxy values", () => {
            process.env.HTTPS_PROXY = "  http://proxy.corp:3128  ";
            const result = getSystemProxyUrl();
            expect(result).toBe("http://proxy.corp:3128");
        });
        it("should reject whitespace-only proxy values", () => {
            process.env.HTTPS_PROXY = "   ";
            const result = getSystemProxyUrl();
            expect(result).toBeUndefined();
        });
        it("should skip empty env var and try next fallback", () => {
            process.env.HTTP_PROXY = "  http://http-proxy:3128  ";
            const result = getSystemProxyUrl();
            expect(result).toBe("http://http-proxy:3128");
        });
        it("should use VS Code setting when all env vars are empty", () => {
            vi.mocked(mockConfig.get).mockReturnValue("  http://vscode-proxy:8080  ");
            const result = getSystemProxyUrl();
            expect(result).toBe("http://vscode-proxy:8080");
        });
        describe("NO_PROXY handling", () => {
            it("should bypass proxy when NO_PROXY exactly matches the target host", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "bedrock.vpce.internal";
                const result = getSystemProxyUrl("https://bedrock.vpce.internal");
                expect(result).toBeUndefined();
            });
            it("should bypass proxy when NO_PROXY is a domain suffix of the target host", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "amazonaws.com";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBeUndefined();
            });
            it("should bypass proxy for all hosts when NO_PROXY is '*'", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "*";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBeUndefined();
            });
            it("should use the proxy when NO_PROXY does not match the target host", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "example.com";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBe("http://proxy.corp:3128");
            });
            it("should handle leading dot and trailing port in NO_PROXY entries", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = ".amazonaws.com:443";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBeUndefined();
            });
            it("should match one entry out of a comma-separated NO_PROXY list", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "example.com, amazonaws.com, other.net";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBeUndefined();
            });
            it("should use the proxy when no entry in a comma-separated NO_PROXY list matches", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "example.com, foo.net, other.org";
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBe("http://proxy.corp:3128");
            });
            it("should also bypass the VS Code proxy when NO_PROXY matches", () => {
                process.env.NO_PROXY = "amazonaws.com";
                vi.mocked(mockConfig.get).mockReturnValue("http://vscode-proxy:8080");
                const result = getSystemProxyUrl("https://bedrock-runtime.us-east-1.amazonaws.com");
                expect(result).toBeUndefined();
            });
            it("should ignore NO_PROXY when no target URL is provided", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "*";
                const result = getSystemProxyUrl();
                expect(result).toBe("http://proxy.corp:3128");
            });
            it("should not bypass when target URL is malformed", () => {
                process.env.HTTPS_PROXY = "http://proxy.corp:3128";
                process.env.NO_PROXY = "amazonaws.com";
                const result = getSystemProxyUrl("not-a-valid-url");
                expect(result).toBe("http://proxy.corp:3128");
            });
        });
    });
    describe("createProxyRoutingRequestHandler", () => {
        // The handler reads only these fields off the request. Building a real HttpRequest would
        // pull in @smithy/protocol-http, which is not a direct dependency, so a literal stands in.
        const requestTo = (hostname, port) => ({ protocol: "https:", hostname, port });
        // The two inner handlers are told apart by how they were built: only the proxied one
        // receives agents.
        const innerHandlers = () => {
            const built = vi.mocked(NodeHttpHandler).mock.results.map((r) => r.value);
            return {
                direct: built.find((h) => h.options === undefined),
                proxied: built.find((h) => h.options?.httpsAgent),
            };
        };
        beforeEach(() => {
            vi.clearAllMocks();
            delete process.env.HTTPS_PROXY;
            delete process.env.https_proxy;
            delete process.env.HTTP_PROXY;
            delete process.env.http_proxy;
            delete process.env.NO_PROXY;
            delete process.env.no_proxy;
            vi.mocked(mockConfig.get).mockReturnValue(undefined);
        });
        it("should return undefined when no proxy is configured", () => {
            expect(createProxyRoutingRequestHandler()).toBeUndefined();
            expect(NodeHttpHandler).not.toHaveBeenCalled();
        });
        it("should build both proxy agents with the keep-alive defaults of the direct route", () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            expect(createProxyRoutingRequestHandler()).toBeDefined();
            const agentOptions = { keepAlive: true, maxSockets: 50 };
            expect(HttpProxyAgent).toHaveBeenCalledWith("http://proxy.corp:3128", agentOptions);
            expect(HttpsProxyAgent).toHaveBeenCalledWith("http://proxy.corp:3128", agentOptions);
            const { proxied } = innerHandlers();
            expect(proxied?.options?.httpAgent).toBe(vi.mocked(HttpProxyAgent).mock.instances[0]);
            expect(proxied?.options?.httpsAgent).toBe(vi.mocked(HttpsProxyAgent).mock.instances[0]);
        });
        it("should send a request through the proxy when NO_PROXY does not cover it", async () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            process.env.NO_PROXY = "example.com";
            const handler = createProxyRoutingRequestHandler();
            const { direct, proxied } = innerHandlers();
            const response = { response: { statusCode: 200 } };
            proxied?.handle.mockResolvedValue(response);
            // The request options carry the abort signal and timeout, so they must reach the route.
            const request = requestTo("bedrock-runtime.us-east-1.amazonaws.com");
            const requestOptions = { abortSignal: new AbortController().signal, requestTimeout: 1234 };
            const result = handler?.handle(request, requestOptions);
            expect(proxied?.handle).toHaveBeenCalledWith(request, requestOptions);
            expect(direct?.handle).not.toHaveBeenCalled();
            await expect(result).resolves.toBe(response);
        });
        it("should send a request directly when NO_PROXY covers its host", async () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            process.env.NO_PROXY = "amazonaws.com";
            const handler = createProxyRoutingRequestHandler();
            const { direct, proxied } = innerHandlers();
            const response = { response: { statusCode: 200 } };
            direct?.handle.mockResolvedValue(response);
            // The host is only known per request, which is the point of deciding here: indexed
            // file contents must not reach a proxy the user excluded.
            const request = requestTo("bedrock-runtime.eu-west-1.amazonaws.com");
            const requestOptions = { abortSignal: new AbortController().signal, requestTimeout: 1234 };
            const result = handler?.handle(request, requestOptions);
            expect(direct?.handle).toHaveBeenCalledWith(request, requestOptions);
            expect(proxied?.handle).not.toHaveBeenCalled();
            await expect(result).resolves.toBe(response);
        });
        it("should send every request directly when NO_PROXY is '*'", () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            process.env.NO_PROXY = "*";
            const handler = createProxyRoutingRequestHandler();
            handler?.handle(requestTo("bedrock-runtime.us-east-1.amazonaws.com"));
            const { direct, proxied } = innerHandlers();
            expect(direct?.handle).toHaveBeenCalledOnce();
            expect(proxied?.handle).not.toHaveBeenCalled();
        });
        it("should match NO_PROXY against the host when the request carries a port", () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            process.env.NO_PROXY = "amazonaws.com";
            const handler = createProxyRoutingRequestHandler();
            handler?.handle(requestTo("bedrock-runtime.us-east-1.amazonaws.com", 8443));
            const { direct, proxied } = innerHandlers();
            expect(direct?.handle).toHaveBeenCalledOnce();
            expect(proxied?.handle).not.toHaveBeenCalled();
        });
        it("should forward configuration updates and teardown to both routes", () => {
            process.env.HTTPS_PROXY = "http://proxy.corp:3128";
            const handler = createProxyRoutingRequestHandler();
            handler?.updateHttpClientConfig("requestTimeout", 1234);
            handler?.destroy();
            const { direct, proxied } = innerHandlers();
            expect(direct?.updateHttpClientConfig).toHaveBeenCalledWith("requestTimeout", 1234);
            expect(proxied?.updateHttpClientConfig).toHaveBeenCalledWith("requestTimeout", 1234);
            expect(direct?.destroy).toHaveBeenCalledOnce();
            expect(proxied?.destroy).toHaveBeenCalledOnce();
        });
    });
});
//# sourceMappingURL=networkProxy.spec.js.map