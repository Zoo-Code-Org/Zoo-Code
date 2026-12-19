import { xaiModels } from "@roo-code/types";
import { calculateApiCostOpenAI } from "../../shared/cost";
describe("Grok catalog cost", () => {
    it.each(["grok-4.6", "grok-4.7"].flatMap((id) => [199_999, 200_000, 200_001].map((input) => ({ id, input }))))("uses the correct tier for $id at $input input tokens", ({ id, input }) => {
        const multiplier = input >= 200_000 ? 2 : 1;
        const result = calculateApiCostOpenAI(xaiModels[id], input, 100, 500, 1000);
        const expected = (((input - 1500) * 2 + 100 * 6 + 1500 * 0.5) * multiplier) / 1_000_000;
        expect(result.totalCost).toBeCloseTo(expected, 10);
    });
});
//# sourceMappingURL=provider-catalog-cost.spec.js.map