import { describe, it, expect, vi, beforeEach } from "vitest";
import { startCallbackServer, stopCallbackServer } from "../callbackServer";
import * as http from "http";
vi.mock("http", () => ({
    createServer: vi.fn(),
}));
function createMockServer() {
    const mockServer = {
        listen: vi.fn((_port, _host, callback) => {
            callback();
            return mockServer;
        }),
        address: vi.fn(() => ({ port: 3000 })),
        on: vi.fn(),
        close: vi.fn(),
    };
    return mockServer;
}
function createMockResponse() {
    return {
        writeHead: vi.fn(),
        end: vi.fn(),
        on: vi.fn((event, cb) => {
            if (event === "finish")
                setImmediate(cb);
        }),
    };
}
describe("startCallbackServer", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        delete process.env.MCP_OAUTH_TEST_MODE;
    });
    it("should start server and resolve with callback result", async () => {
        const mockServer = createMockServer();
        vi.mocked(http.createServer).mockReturnValue(mockServer);
        const promise = startCallbackServer();
        const { server, port, result } = await promise;
        expect(port).toBe(3000);
        expect(server).toBe(mockServer);
        expect(mockServer.listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.any(Function));
        // Simulate callback request
        const requestCall = mockServer.on.mock.calls.find((call) => call[0] === "request");
        const requestHandler = requestCall ? requestCall[1] : vi.fn();
        const mockReq = {
            url: "/callback?code=test-code&state=test-state",
            method: "GET",
        };
        const mockRes = createMockResponse();
        requestHandler(mockReq, mockRes);
        const callbackResult = await result;
        expect(callbackResult.code).toBe("test-code");
        expect(callbackResult.state).toBe("test-state");
        expect(mockRes.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
            "Content-Type": "text/html; charset=utf-8",
        }));
        expect(mockRes.end).toHaveBeenCalledWith(expect.stringContaining('<meta charset="utf-8">'));
    });
    it.each(["localhost", "127.0.0.1"])("should bind to the configured loopback host %s", async (host) => {
        const mockServer = createMockServer();
        vi.mocked(http.createServer).mockReturnValue(mockServer);
        const { result, cancel } = await startCallbackServer(33418, undefined, host);
        const cancellation = expect(result).rejects.toThrow("Callback cancelled");
        cancel();
        expect(mockServer.listen).toHaveBeenCalledWith(33418, host, expect.any(Function));
        await cancellation;
    });
    it("should resolve only on the configured callback path", async () => {
        const mockServer = createMockServer();
        vi.mocked(http.createServer).mockReturnValue(mockServer);
        const { result } = await startCallbackServer(19876, undefined, "127.0.0.1", "/mcp/oauth/callback");
        const requestCall = mockServer.on.mock.calls.find((call) => call[0] === "request");
        const requestHandler = requestCall ? requestCall[1] : vi.fn();
        const defaultPathRes = createMockResponse();
        requestHandler({ url: "/callback?code=wrong-path", method: "GET" }, defaultPathRes);
        expect(defaultPathRes.writeHead).toHaveBeenCalledWith(404);
        requestHandler({ url: "/mcp/oauth/callback?code=test-code", method: "GET" }, createMockResponse());
        expect((await result).code).toBe("test-code");
    });
    it("should reject invalid state", async () => {
        const mockServer = createMockServer();
        vi.mocked(http.createServer).mockReturnValue(mockServer);
        const promise = startCallbackServer(undefined, "expected-state");
        const { result } = await promise;
        // Simulate callback request with wrong state
        const requestCall = mockServer.on.mock.calls.find((call) => call[0] === "request");
        const requestHandler = requestCall ? requestCall[1] : vi.fn();
        const mockReq = {
            url: "/callback?code=test-code&state=wrong-state",
            method: "GET",
        };
        const mockRes = createMockResponse();
        requestHandler(mockReq, mockRes);
        await expect(result).rejects.toThrow("Invalid state parameter");
        expect(mockRes.writeHead).toHaveBeenCalledWith(400, expect.objectContaining({
            "Content-Type": "text/html; charset=utf-8",
        }));
        expect(mockRes.end).toHaveBeenCalledWith(expect.stringContaining('<meta charset="utf-8">'));
    });
});
describe("stopCallbackServer", () => {
    it("should close the server", async () => {
        const mockServer = {
            close: vi.fn((callback) => callback()),
        };
        await stopCallbackServer(mockServer, () => { });
        expect(mockServer.close).toHaveBeenCalled();
    });
    it("should call the cancel function before closing", async () => {
        const mockServer = {
            close: vi.fn((callback) => callback()),
        };
        const cancel = vi.fn();
        await stopCallbackServer(mockServer, cancel);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(mockServer.close).toHaveBeenCalled();
    });
});
describe("startCallbackServer in test mode", () => {
    it("should resolve immediately with mock auth code when MCP_OAUTH_TEST_MODE is set", async () => {
        process.env.MCP_OAUTH_TEST_MODE = "true";
        try {
            const { port, result, cancel } = await startCallbackServer(undefined, "test-state");
            expect(port).toBe(3000);
            expect(typeof cancel).toBe("function");
            const callbackResult = await result;
            expect(callbackResult.code).toBe("test-auth-code");
            expect(callbackResult.state).toBe("test-state");
        }
        finally {
            delete process.env.MCP_OAUTH_TEST_MODE;
        }
    });
});
//# sourceMappingURL=callbackServer.spec.js.map