import { extractCacheReadTokens } from "../utils/usage-tokens";
describe("extractCacheReadTokens", () => {
    it("extracts cached tokens across OpenAI, Anthropic, and DeepSeek usage shapes", () => {
        expect(extractCacheReadTokens({ prompt_tokens_details: { cached_tokens: 1200 } })).toBe(1200);
        expect(extractCacheReadTokens({ input_tokens_details: { cached_tokens: 800 } })).toBe(800);
        expect(extractCacheReadTokens({ prompt_cache_hit_tokens: 640 })).toBe(640);
        expect(extractCacheReadTokens({ cache_read_input_tokens: 512 })).toBe(512);
        expect(extractCacheReadTokens({ cached_tokens: 256 })).toBe(256);
    });
    it("preserves explicit zero counts and falls back to positive aliases or undefined", () => {
        expect(extractCacheReadTokens(undefined)).toBeUndefined();
        expect(extractCacheReadTokens({ prompt_tokens: 10 })).toBeUndefined();
        expect(extractCacheReadTokens({ prompt_tokens_details: { cached_tokens: 0 } })).toBe(0);
        expect(extractCacheReadTokens({ prompt_cache_hit_tokens: 0 })).toBe(0);
        expect(extractCacheReadTokens({ cache_read_input_tokens: 0, prompt_cache_hit_tokens: 640 })).toBe(640);
    });
});
//# sourceMappingURL=usage-tokens.spec.js.map