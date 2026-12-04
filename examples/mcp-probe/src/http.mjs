// Bearer tokens only, no cookies, so a browser-based MCP client may call from any origin.
export const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, dpop, mcp-protocol-version, mcp-session-id',
    'access-control-expose-headers': 'www-authenticate, mcp-session-id'
};

// One line per request, for `wrangler tail`. Never a token, a query string or a request body.
export function log(entry) {
    console.log(JSON.stringify({ probe: 1, ...entry }));
}

// Stream-bounded text reader: returns null once the payload exceeds maxBytes without buffering unbounded input.
export async function readBoundedText(request, maxBytes) {
    const length = Number(request.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
        await request.body?.cancel().catch(() => {});
        return null;
    }
    if (!request.body) return '';
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                return null;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8').decode(out);
}
