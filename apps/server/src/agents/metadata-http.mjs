import { invariant } from '../lib/errors.mjs';
import { cleanUrl } from './uris.mjs';
import {
    boundedFetch,
    isPrivateOrReservedIp,
    readBoundedBytes,
    requirePublicHttps
} from '../vendor/worker-core/worker-core.mjs';

const decoder = new TextDecoder();

// Conservative public-address classification backed by @vibernt/worker-core: deny special-purpose ranges and private networks.
export function publicAddress(address) {
    return !isPrivateOrReservedIp(address);
}

export async function boundedJson(response, limit = 65536) {
    if (!response.ok || response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400) ||
        (response.headers.has('content-length') && Number(response.headers.get('content-length')) > limit)) {
        if (response.body) await response.body.cancel();
        invariant(false, 'invalid_client_metadata', 'Metadata fetch failed, redirected, or exceeded the size limit.');
    }
    invariant(response.body, 'invalid_client_metadata', 'Empty metadata response.');
    let bytes;
    try {
        bytes = await readBoundedBytes(response.body, limit);
    } catch (error) {
        if (error?.code === 'UPSTREAM_SIZE') invariant(false, 'invalid_client_metadata', 'Metadata is too large.');
        throw error;
    }
    try { return JSON.parse(decoder.decode(bytes)); }
    catch { invariant(false, 'invalid_client_metadata', 'Invalid metadata JSON.'); }
}

export function metadataUrl(id) {
    const url = cleanUrl(id, 'invalid_client_metadata');
    // Port 443 only: any other port turns the fetcher into a timing oracle for port probes (S10).
    invariant(url.protocol === 'https:' && url.href === id && !url.port && !url.hostname.endsWith('.'),
        'invalid_client_metadata', 'Client ID must be a public HTTPS URL.');
    const literal = url.hostname.includes(':') || /^[\d.]+$/.test(url.hostname);
    invariant(!literal || publicAddress(url.hostname), 'invalid_client_metadata', 'Private or reserved client address.');
    try {
        requirePublicHttps(id, { allowQuery: true, allowIpLiterals: true });
    } catch {
        invariant(false, 'invalid_client_metadata', 'Client ID must be a public HTTPS URL.');
    }
    return { url, literal };
}

export const fetchMetadata = id => fetchJson(id, ['application/json']);

export async function fetchJson(id, types) {
    const { url, literal } = metadataUrl(id);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
    let rejected;
    try {
        if (!literal) {
            // Fixed resolver, both address families; any forbidden answer fails the request.
            const answers = await Promise.all(['A', 'AAAA'].map(async type => {
                const dns = new URL('https://cloudflare-dns.com/dns-query');
                dns.search = new URLSearchParams({ name: url.hostname, type }).toString();
                const { response: dnsRes, text: dnsText } = await boundedFetch(
                    dns.href,
                    { headers: { accept: 'application/dns-json' } },
                    { maxBytes: 65536, timeoutMs: 5000, signal: controller.signal }
                );
                if (!dnsRes.ok) invariant(false, 'invalid_client_metadata', 'Metadata fetch failed, redirected, or exceeded the size limit.');
                let data;
                try { data = JSON.parse(dnsText); }
                catch { invariant(false, 'invalid_client_metadata', 'Invalid metadata JSON.'); }
                invariant(data.Status === 0, 'invalid_client_metadata', 'Client DNS resolution failed.');
                return (data.Answer || []).filter(record => [1, 28].includes(record.type)).map(record => record.data);
            }));
            invariant(answers.flat().length > 0 && answers.flat().every(publicAddress), 'invalid_client_metadata', 'Client DNS contains private or reserved addresses.');
        }
        // Production uses Workers global fetch, with its public-network egress boundary; no service/VPC binding.
        const { response, text } = await boundedFetch(
            id,
            { headers: { accept: 'application/json' } },
            {
                maxBytes: 65536,
                timeoutMs: 5000,
                allowIpLiterals: true,
                signal: controller.signal,
                fetchImpl: async (target, init) => {
                    const res = await fetch(target, init);
                    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return res;
                    if (!res.ok) {
                        if (res.body) await res.body.cancel();
                        try { invariant(false, 'invalid_client_metadata', 'Metadata fetch failed, redirected, or exceeded the size limit.'); }
                        catch (err) { rejected = err; throw err; }
                    }
                    const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
                    if (!types.includes(type)) {
                        if (res.body) await res.body.cancel();
                        try { invariant(false, 'invalid_client_metadata', 'Metadata must be served as {types}.', 400, { types: types.join(' or ') }); }
                        catch (err) { rejected = err; throw err; }
                    }
                    return res;
                }
            }
        );
        let document;
        try { document = JSON.parse(text); }
        catch { invariant(false, 'invalid_client_metadata', 'Invalid metadata JSON.'); }
        return { document, headers: response.headers };
    } catch (error) {
        if (rejected) throw rejected;
        if (error?.code === 'UPSTREAM_REDIRECT' || error?.code === 'UPSTREAM_SIZE') {
            invariant(false, 'invalid_client_metadata', 'Metadata fetch failed, redirected, or exceeded the size limit.');
        }
        if (error?.code === 'invalid_client_metadata') throw error;
        invariant(false, 'invalid_client_metadata', 'Client metadata DNS or HTTPS request failed (5 second deadline).');
    } finally { clearTimeout(timer); }
}

// Documents are cached for at least five minutes, whatever their headers say, so an uncacheable document is not
// refetched on every refresh (S10). The ceiling stays one hour.
export const CACHE_FLOOR_MS = 300000;
export const cacheLifetime = (headers, now = Date.now()) => Math.max(CACHE_FLOOR_MS, headerLifetime(headers, now));
export function headerLifetime(headers, now = Date.now()) {
    const cc = headers.get('cache-control') || '';
    if (/(?:^|,)\s*(?:no-store|no-cache|private)\b/i.test(cc) || headers.get('vary') === '*') return 0;
    const age = Number(headers.get('age') || 0);
    if (!Number.isFinite(age) || age < 0) return 0;
    const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i.exec(cc);
    const date = Date.parse(headers.get('date') || ''), expires = Date.parse(headers.get('expires') || '');
    const lifetime = match ? Number(match[1]) * 1000 : Number.isFinite(expires) ? expires - (Number.isFinite(date) ? date : now) : 0;
    const elapsed = Math.max(age * 1000, Number.isFinite(date) ? now - date : 0);
    return Math.max(0, Math.min(3600000, lifetime - elapsed));
}
