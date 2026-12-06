// @vibernt/worker-core 0.1.0 types-sha256 8ef3659433e6ab07121a84acd85aafd19689ca72d177a62f4b837bd6047422cd
export declare const APP_ERROR_SYMBOL: unique symbol;
export interface AppErrorOptions {
    /** HTTP status code (defaults to 400). */
    status?: number;
    /** Optional structured error details (scrubbed before public serialization). */
    details?: unknown;
    /** Optional HTTP response headers (e.g. Retry-After, WWW-Authenticate). */
    headers?: Record<string, string>;
    /** Whether message and details may be serialized to callers (defaults to true). */
    expose?: boolean;
    /** Optional underlying error cause (never serialized publicly). */
    cause?: unknown;
}
/**
 * Structured, public-safe application error shared across Workers, HTTP handlers, and MCP tools.
 */
export declare class AppError extends Error {
    readonly [APP_ERROR_SYMBOL] = true;
    readonly code: string;
    readonly status: number;
    readonly details?: unknown;
    readonly headers?: Record<string, string>;
    readonly expose: boolean;
    constructor(code: string, message: string, options?: AppErrorOptions);
    /** Status-first convenience constructor for HTTP handlers. */
    static http(status: number, code: string, message: string, options?: Omit<AppErrorOptions, 'status'>): AppError;
}
/**
 * Recognizes AppError instances both in-process and across separately bundled vendor copies.
 */
export declare function isAppError(error: unknown): error is AppError;
/**
 * Asserts a truthy condition, throwing a structured `AppError` on failure.
 */
export declare function invariant(condition: unknown, code: string, message: string, statusOrOptions?: number | AppErrorOptions, details?: unknown): asserts condition;

export interface ScrubOptions {
    /** Minimum substring window length matched against explicit secrets (default 6, minimum 4). */
    minFragmentLength?: number;
    /** Replacement placeholder (default '[redacted]'). */
    replacement?: string;
    /** Also scrub well-known credential shapes, headers, query params, and JWTs (default true). */
    maskPatterns?: boolean;
    /** Also mask generic key=value / key: value / --flag=value assignments in logs (default false). */
    maskKeyValues?: boolean;
    /** Also mask email addresses in scrubbed log text (default false). */
    maskEmails?: boolean;
    /** Include URL-encoded variants of explicit secrets when >= 6 chars (default true). */
    includeUrlEncoded?: boolean;
}
/**
 * Scrubs explicit secret strings (including sliding-window substring fragments of `minFragmentLength`,
 * default 6) and common credential patterns from arbitrary text.
 */
export declare function scrubSecrets(text: unknown, secrets?: readonly unknown[], options?: ScrubOptions): string;
/**
 * Scrubs full secrets, credential patterns, and >=12-char slices from generated replies
 * without masking ordinary 6-character words in prose or code.
 */
export declare function scrubReplyText(text: unknown, secrets?: readonly unknown[], options?: Omit<ScrubOptions, 'minFragmentLength'>): string;
/**
 * Recursively scrubs strings, keys, and sensitive key names inside structured JSON-like values.
 */
export declare function redactValue(value: unknown, secrets?: readonly unknown[], options?: ScrubOptions): unknown;
/**
 * Redacts sensitive HTTP headers (Authorization, Cookie, API keys, CSRF tokens, etc.)
 * and scrubs any explicit secret fragments from remaining header values.
 */
export declare function redactHeaders(headers: Headers | HeadersInit | Record<string, string | readonly string[] | undefined>, secrets?: readonly unknown[], extraSensitiveHeaders?: readonly string[], options?: ScrubOptions): Record<string, string>;
/**
 * Redacts URL userinfo credentials, sensitive query parameters, and explicit secret fragments.
 */
export declare function redactUrl(input: string | URL, secrets?: readonly unknown[], extraSensitiveParams?: readonly string[], options?: ScrubOptions): string;
/**
 * Returns a copy of `error` whose message, stack, details, headers, and cause are scrubbed of secrets.
 */
export declare function scrubError(error: AppError, secrets?: readonly unknown[], options?: ScrubOptions): AppError;
export declare function scrubError(error: unknown, secrets?: readonly unknown[], options?: ScrubOptions): Error;

export interface ErrorResponseOptions {
    /** Explicit secrets to scrub from error messages, details, and internal logs. */
    secrets?: readonly unknown[];
    /** Optional correlation / request ID included in the error payload. */
    requestId?: string;
    /** Public payload wire shape: 'nested' ({ error: { code, message } }) or 'flat' ({ error: code, message }). */
    shape?: 'nested' | 'flat';
    /** Fallback message used for non-exposed or internal errors. */
    defaultInternalMessage?: string;
    /** Additional response headers (cache-control: no-store is always enforced unless explicitly overridden). */
    headers?: HeadersInit;
    /** Optional observer called with scrubbed diagnostics for internal / unexposed errors. */
    onInternalError?: (info: {
        requestId?: string;
        name?: string;
        message: string;
        stack?: string;
    }) => void;
}
export interface SerializedErrorResult {
    status: number;
    headers: Record<string, string>;
    body: Record<string, unknown>;
}
/**
 * Serializes an arbitrary thrown value into a scrubbed, public-safe status code, headers, and JSON body.
 * Non-`AppError` exceptions never expose internal messages or stack traces to callers.
 */
export declare function toErrorPayload(error: unknown, options?: ErrorResponseOptions): SerializedErrorResult;
/**
 * Converts an arbitrary error into a scrubbed JSON `Response` with `cache-control: no-store`.
 */
export declare function toErrorResponse(error: unknown, options?: ErrorResponseOptions): Response;

/**
 * Returns `true` if `ip` is a private, loopback, link-local, CGNAT, cloud-metadata,
 * IPv4-mapped IPv6, transition, multicast, or malformed IP literal.
 */
export declare function isPrivateOrReservedIp(ip: string): boolean;
/**
 * Returns `true` if `host` is a private/reserved IP (including octal/hex/decimal/mapped-IPv6 forms),
 * loopback, single-label name, or reserved internal DNS domain.
 */
export declare function isPrivateOrReservedHost(host: string): boolean;
/**
 * Merges and deduplicates normalized host allowlist rules.
 */
export declare function mergeAllowedHosts(base: readonly string[], extra?: readonly string[]): string[];
/**
 * Matches a normalized hostname against an allowlist of exact hosts, single-label wildcards (`*.domain`),
 * multi-level wildcards (`**.domain`), or prefix globs (`*-suffix.domain`).
 */
export declare function isHostAllowed(host: string, allowedHosts: readonly string[], options?: {
    multiLevelWildcard?: boolean;
}): boolean;
export interface RequirePublicHttpsOptions {
    /** Optional host allowlist (exact, `*.domain`, `**.domain`, or `*-suffix.domain`). */
    allowedHosts?: readonly string[];
    /** Whether query strings are permitted (default `true`; set `false` for provider base URLs). */
    allowQuery?: boolean;
    /** Whether URL fragments are permitted (default `false`). */
    allowFragment?: boolean;
    /** Whether public literal IPs are permitted (default `false`). Private/reserved IPs are always blocked. */
    allowIpLiterals?: boolean;
    /** Allowed port strings besides implicit 443 (`''` or `'443'`). */
    allowedPorts?: readonly string[];
    /** Allow `*.domain` to match multi-level subdomains (default `false`, single-label only). */
    multiLevelWildcard?: boolean;
}
/**
 * Validates that `input` is a credential-free public HTTPS URL on port 443 (and optionally allowlisted),
 * blocking private/reserved/loopback/metadata IPs, literal IPs (by default), and internal hostnames.
 */
export declare function requirePublicHttps(input: string | URL, options?: RequirePublicHttpsOptions): URL;
/**
 * Reads a `ReadableStream<Uint8Array>` up to `maxBytes`, cancelling and releasing locks on overflow.
 */
export declare function readBoundedBytes(stream: ReadableStream<Uint8Array> | null, maxBytes: number, errorCode?: string): Promise<Uint8Array>;
/**
 * Decodes a `ReadableStream<Uint8Array>` up to `maxBytes` as UTF-8 text.
 */
export declare function readBoundedText(stream: ReadableStream<Uint8Array> | null, maxBytes: number, options?: {
    fatalUtf8?: boolean;
    errorCode?: string;
}): Promise<string>;
export interface BoundedFetchOptions extends RequirePublicHttpsOptions {
    /** Maximum response body bytes to buffer (default 4 MiB). */
    maxBytes?: number;
    /** Request timeout in milliseconds (default 30,000 ms). */
    timeoutMs?: number;
    /** Custom fetch implementation (useful for service bindings or tests). */
    fetchImpl?: typeof fetch;
    /** Explicit secrets to scrub from any thrown errors. */
    secrets?: readonly unknown[];
    /** Optional caller abort signal. */
    signal?: AbortSignal;
    /** Set to `false` only when calling a pre-validated internal/binding URL. */
    validateUrl?: boolean;
}
export interface BoundedFetchResult {
    response: Response;
    bytes: Uint8Array;
    text: string;
}
/**
 * Hardened `fetch` wrapper for Workers & Node 22+: enforces public HTTPS + SSRF blocking,
 * refuses redirects (`redirect: 'manual'`), applies timeout + streaming byte cap, and scrubs secrets.
 */
export declare function boundedFetch(url: string | URL, init?: RequestInit, options?: BoundedFetchOptions): Promise<BoundedFetchResult>;

export type KeyMaterial = string | Uint8Array | ArrayBuffer;
export interface KeyEntry {
    kid: string;
    key: KeyMaterial;
}
export interface KeyringConfig {
    active: KeyMaterial | KeyEntry;
    previous?: readonly (KeyMaterial | KeyEntry)[] | string;
}
export interface SealOptions {
    /** Additional authenticated data bound into the AES-GCM authentication tag. */
    aad?: string | Uint8Array;
    /** Optional override kid (must exist as the active key if supplied). */
    kid?: string;
}
export interface OpenOptions {
    /** Additional authenticated data that must match the value passed to `seal`. */
    aad?: string | Uint8Array;
}
export interface EnvelopeInfo {
    version: string;
    kid: string;
    ivLength: number;
    ciphertextLength: number;
}
/** Encodes bytes as lowercase hexadecimal. */
export declare function toHex(bytes: ArrayBuffer | Uint8Array): string;
/** Decodes a hexadecimal string into bytes. Throws `INVALID_ENCODING` on invalid input. */
export declare function fromHex(hex: string): Uint8Array;
/** Encodes bytes as standard padded base64 (safe for arbitrarily large buffers). */
export declare function toBase64(bytes: ArrayBuffer | Uint8Array): string;
/** Decodes standard or URL-safe base64 (with or without padding). */
export declare function fromBase64(text: string): Uint8Array;
/** Encodes bytes as unpadded base64url. */
export declare function toBase64Url(bytes: ArrayBuffer | Uint8Array): string;
/**
 * Decodes unpadded base64url. When `strict` is true (default), rejects non-canonical trailing bits.
 */
export declare function fromBase64Url(text: string, options?: {
    strict?: boolean;
}): Uint8Array;
/** Generates `length` cryptographically random bytes via `crypto.getRandomValues`. */
export declare function randomBytes(length: number): Uint8Array;
/** Generates a cryptographically random base64url token (`byteLength` defaults to 32 = 256 bits). */
export declare function randomToken(byteLength?: number): string;
/** Generates a cryptographically random lowercase hex token (`byteLength` defaults to 16 = 128 bits). */
export declare function randomHex(byteLength?: number): string;
/** Computes raw SHA-256 digest bytes via Web Crypto. */
export declare function sha256(input: string | Uint8Array | ArrayBuffer): Promise<Uint8Array>;
/** Computes lowercase hex SHA-256 digest. */
export declare function sha256Hex(input: string | Uint8Array | ArrayBuffer): Promise<string>;
/** Computes unpadded base64url SHA-256 digest. */
export declare function sha256Base64Url(input: string | Uint8Array | ArrayBuffer): Promise<string>;
/**
 * Constant-time equality comparison for strings or byte buffers across both `workerd` and Node 22+.
 * Uses native `crypto.subtle.timingSafeEqual` when available and lengths match, and never exits early
 * on differing lengths.
 */
export declare function timingSafeEqual(a: string | Uint8Array | ArrayBuffer, b: string | Uint8Array | ArrayBuffer): boolean;
/** Derives raw bits using HKDF-SHA256. */
export declare function hkdfDeriveBits(ikm: KeyMaterial, options?: {
    salt?: string | Uint8Array;
    info?: string | Uint8Array;
    bits?: number;
}): Promise<Uint8Array>;
/** Derives an AES-256-GCM `CryptoKey` using HKDF-SHA256. */
export declare function hkdfDeriveAesKey(ikm: KeyMaterial, options?: {
    salt?: string | Uint8Array;
    info?: string | Uint8Array;
    usages?: readonly ('encrypt' | 'decrypt')[];
}): Promise<CryptoKey>;
/** Derives an HMAC-SHA256 `CryptoKey` using HKDF-SHA256. */
export declare function hkdfDeriveHmacKey(ikm: KeyMaterial, options?: {
    salt?: string | Uint8Array;
    info?: string | Uint8Array;
    usages?: readonly ('sign' | 'verify')[];
}): Promise<CryptoKey>;
/** Computes raw HMAC-SHA256 signature bytes. */
export declare function hmacSignBytes(key: KeyMaterial | CryptoKey, data: string | Uint8Array | ArrayBuffer): Promise<Uint8Array>;
/** Computes an HMAC-SHA256 signature formatted as `'hex'` (default), `'base64url'`, or `'base64'`. */
export declare function hmacSign(key: KeyMaterial | CryptoKey, data: string | Uint8Array | ArrayBuffer, options?: {
    format?: 'hex' | 'base64url' | 'base64';
}): Promise<string>;
/**
 * Verifies an HMAC-SHA256 signature using Web Crypto constant-time MAC verification.
 * Accepts a single key or an array of keys for secret rotation.
 */
export declare function hmacVerify(key: KeyMaterial | CryptoKey | readonly (KeyMaterial | CryptoKey)[], data: string | Uint8Array | ArrayBuffer, signature: string | Uint8Array, options?: {
    format?: 'hex' | 'base64url' | 'base64' | 'auto';
}): Promise<boolean>;
/**
 * Derives a deterministic, non-secret 16-char hex key identifier (`kid`) from a 256-bit key
 * via HMAC-SHA256 over a fixed domain label.
 */
export declare function deriveKeyId(key: KeyMaterial): Promise<string>;
/** Inspects a sealed envelope's version, `kid`, IV length, and ciphertext length without decrypting. */
export declare function inspectEnvelope(envelope: string): EnvelopeInfo | null;
export interface Keyring {
    activeKid(): Promise<string>;
    kids(): Promise<string[]>;
    sealBytes(plaintext: Uint8Array | ArrayBuffer, options?: SealOptions): Promise<string>;
    openBytes(envelope: string, options?: OpenOptions): Promise<Uint8Array>;
    seal(plaintext: string, options?: SealOptions): Promise<string>;
    open(envelope: string, options?: OpenOptions): Promise<string>;
    sealJson(value: unknown, options?: SealOptions): Promise<string>;
    openJson<T = unknown>(envelope: string, options?: OpenOptions): Promise<T>;
}
/**
 * Creates a rotating AES-256-GCM keyring from an active 256-bit key and optional previous keys
 * (accepted as an array of keys/entries or a comma-separated string).
 */
export declare function createKeyring(config: KeyringConfig | KeyMaterial | KeyEntry): Keyring;
export type KeyOrKeyring = Keyring | KeyringConfig | KeyMaterial | KeyEntry;
/** Seals UTF-8 text into a versioned `v1.<kid>.<iv>.<ct>` AES-256-GCM envelope. */
export declare function seal(keyOrRing: KeyOrKeyring, plaintext: string, options?: SealOptions): Promise<string>;
/** Opens and authenticates a `v1.<kid>.<iv>.<ct>` envelope as UTF-8 text. */
export declare function open(keyOrRing: KeyOrKeyring, envelope: string, options?: OpenOptions): Promise<string>;
/** Seals raw bytes into a versioned `v1.<kid>.<iv>.<ct>` AES-256-GCM envelope. */
export declare function sealBytes(keyOrRing: KeyOrKeyring, plaintext: Uint8Array | ArrayBuffer, options?: SealOptions): Promise<string>;
/** Opens and authenticates a `v1.<kid>.<iv>.<ct>` envelope as raw bytes. */
export declare function openBytes(keyOrRing: KeyOrKeyring, envelope: string, options?: OpenOptions): Promise<Uint8Array>;
/** Seals a JSON-serializable value into a versioned `v1.<kid>.<iv>.<ct>` AES-256-GCM envelope. */
export declare function sealJson(keyOrRing: KeyOrKeyring, value: unknown, options?: SealOptions): Promise<string>;
/** Opens and parses a JSON value from a `v1.<kid>.<iv>.<ct>` envelope. */
export declare function openJson<T = unknown>(keyOrRing: KeyOrKeyring, envelope: string, options?: OpenOptions): Promise<T>;

export interface CanonicalOptions {
    /**
     * Key sort order: `'utf16'` (RFC 8785 JCS default) or `'codePoint'` (Python `cri.util.canonical` parity).
     */
    keyOrder?: 'utf16' | 'codePoint';
    /** Allow BigInt integers serialized as decimal numbers (default `false`, matching strict JSON). */
    allowBigInt?: boolean;
    /** Maximum nesting depth before failing closed (default 64). */
    maxDepth?: number;
}
/**
 * Deterministic RFC 8785-style canonical JSON serialization with sorted keys, zero whitespace,
 * `-0` -> `0` normalization, cycle detection, and strict refusal of `NaN`, `Infinity`, and non-JSON values.
 */
export declare function canonicalJson(value: unknown, options?: CanonicalOptions): string;
/**
 * Computes the SHA-256 digest of `canonicalJson(value, options)`.
 * Formats: `'hex'` (default 64-char hex), `'base64url'`, or `'sha256'` (`sha256:<hex>`).
 */
export declare function canonicalSha256(value: unknown, options?: CanonicalOptions & {
    format?: 'hex' | 'base64url' | 'sha256';
}): Promise<string>;

export declare const WORKER_CORE_VERSION = "0.1.0";
