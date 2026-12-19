import childProcess from "node:child_process";
import { Duplex, PassThrough } from "node:stream";
import { playTts, setTtsEnabled } from "../tts";
const alphabet = ["a", '"', "\\", "\n", "\u0000", "😀"];
const generatedTexts = alphabet.flatMap((first) => [
    first,
    ...alphabet.flatMap((second) => [first + second, ...alphabet.map((third) => first + second + third)]),
]);
async function captureFestivalInput(text) {
    let input = "";
    const stdin = new Duplex({
        read: () => undefined,
        write(chunk, _encoding, callback) {
            input += chunk.toString("utf8");
            callback();
        },
    });
    const stderr = new PassThrough();
    const child = Object.assign(new childProcess.ChildProcess(), { stdin, stderr });
    stdin.once("finish", () => child.emit("exit", 0, null));
    const spawn = vi.spyOn(childProcess, "spawn").mockReturnValue(child);
    setTtsEnabled(true);
    await playTts(text);
    return { input, spawn };
}
describe.skipIf(process.platform !== "linux")("Festival speech input", () => {
    afterEach(() => {
        setTtsEnabled(false);
        vi.restoreAllMocks();
    });
    it.each([
        ["Café\nNext line", "Café\nNext line"],
        ['File "notes" and C:\\new\\', String.raw `File \"notes\" and C:\\new\\`],
        ['A backslash before a quote: \\"', String.raw `A backslash before a quote: \\\"`],
        ["Control \u0000 text", "Control \u0000 text"],
        ["a".repeat(6000) + ' (literal "text")', "a".repeat(6000) + String.raw ` (literal \"text\")`],
    ].map(([text, expectedLiteral], index) => ({
        name: [
            "Unicode and newline",
            "quotes and backslashes",
            "backslash before quote",
            "NUL bytes",
            "long text with quotes",
        ][index],
        text,
        expectedLiteral,
    })))("keeps $name inside the Festival string literal", async ({ text, expectedLiteral }) => {
        const { input, spawn } = await captureFestivalInput(text);
        expect(spawn).toHaveBeenCalledWith("festival", ["--pipe"], {});
        expect(input.slice(input.indexOf("(SayText "))).toBe(`(SayText "${expectedLiteral}")`);
    });
    it("keeps generated speech inside one Festival string and preserves its value", async () => {
        for (const text of generatedTexts) {
            const { input } = await captureFestivalInput(text);
            const expression = input.slice(input.indexOf("(SayText "));
            expect(expression).toMatch(/^\(SayText "(?:[^"\\]|\\["\\])*"\)$/u);
            const literal = expression.slice('(SayText "'.length, -2);
            expect(literal.replace(/\\(["\\])/gu, "$1")).toBe(text);
        }
    });
});
describe("Other speech platforms", () => {
    afterEach(() => {
        setTtsEnabled(false);
        vi.restoreAllMocks();
    });
    it.each(["darwin", "win32"])("keeps original text on %s", async (platform) => {
        const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
        const say = require("say");
        const speak = vi.spyOn(say, "speak").mockImplementation((_text, _voice, _speed, callback) => callback?.());
        try {
            Object.defineProperty(process, "platform", { value: platform });
            setTtsEnabled(true);
            for (const text of generatedTexts) {
                speak.mockClear();
                await playTts(text);
                expect(speak).toHaveBeenCalledWith(text, undefined, 1, expect.any(Function));
            }
        }
        finally {
            Object.defineProperty(process, "platform", descriptor);
        }
    });
});
//# sourceMappingURL=tts.spec.js.map