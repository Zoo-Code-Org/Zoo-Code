import { vi } from "vitest";
function createDefaultFsPromisesMock() {
    return {
        readFile: vi.fn().mockResolvedValue(""),
        writeFile: vi.fn().mockResolvedValue(undefined),
        access: vi.fn().mockResolvedValue(undefined),
    };
}
export function mockFsPromises(overrides = {}) {
    return {
        ...createDefaultFsPromisesMock(),
        ...overrides,
    };
}
export function resetFsPromises(mock) {
    mock.readFile.mockReset().mockResolvedValue("");
    mock.writeFile.mockReset().mockResolvedValue(undefined);
    mock.access.mockReset().mockResolvedValue(undefined);
}
//# sourceMappingURL=fs.js.map