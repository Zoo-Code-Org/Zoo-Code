export async function* asyncStreamFrom(chunks) {
    for (const chunk of chunks) {
        yield chunk;
    }
}
export async function collectStream(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return chunks;
}
export function sseResponse(body) {
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
//# sourceMappingURL=stream.js.map