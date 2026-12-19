import * as fs from "fs/promises";
import * as path from "path";
import * as yaml from "yaml";
import { z } from "zod";
import { modeMarketplaceItemSchema, mcpMarketplaceItemSchema, } from "@roo-code/types";
const modeMarketplaceResponse = z.object({
    items: z.array(modeMarketplaceItemSchema),
});
const mcpMarketplaceResponse = z.object({
    items: z.array(mcpMarketplaceItemSchema),
});
export class ConfigLoader {
    marketplacePath;
    constructor(extensionPath) {
        this.marketplacePath = path.join(extensionPath, "assets", "marketplace");
    }
    async loadAllItems() {
        const [modes, mcps] = await Promise.all([this.fetchModes(), this.fetchMcps()]);
        return [...modes, ...mcps];
    }
    async fetchModes() {
        const data = await this.readMarketplaceFile("modes.yml");
        const yamlData = yaml.parse(data);
        const validated = modeMarketplaceResponse.parse(yamlData);
        const items = validated.items.map((item) => ({
            type: "mode",
            ...item,
        }));
        return items;
    }
    async fetchMcps() {
        const data = await this.readMarketplaceFile("mcps.yml");
        const yamlData = yaml.parse(data);
        const validated = mcpMarketplaceResponse.parse(yamlData);
        const items = validated.items.map((item) => ({
            type: "mcp",
            ...item,
        }));
        return items;
    }
    async readMarketplaceFile(fileName) {
        return fs.readFile(path.join(this.marketplacePath, fileName), "utf-8");
    }
    async getItem(id, type) {
        const items = await this.loadAllItems();
        return items.find((item) => item.id === id && item.type === type) || null;
    }
}
//# sourceMappingURL=ConfigLoader.js.map