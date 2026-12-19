import { Bm25Ranker } from "./Bm25Ranker";
// The embeddings implementation (#576) can select its provider here.
export function createRanker() {
    return new Bm25Ranker();
}
//# sourceMappingURL=index.js.map