// @vibernt/worker-core 0.1.0 body-sha256 3a4401761e9bc735fb340a536c25a242e2f39e2fc97e2432f44b841b57f741b3
// packages/worker-core/dist/esm/error-core.js
var APP_ERROR_SYMBOL = /* @__PURE__ */ Symbol.for("@vibernt/worker-core/AppError");
var AppError = class _AppError extends Error {
  [APP_ERROR_SYMBOL] = true;
  code;
  status;
  details;
  headers;
  expose;
  constructor(code, message, options = {}) {
    super(message, options.cause !== void 0 ? { cause: options.cause } : void 0);
    this.name = "AppError";
    this.code = code;
    this.status = options.status ?? 400;
    this.expose = options.expose ?? true;
    if (options.details !== void 0)
      this.details = options.details;
    if (options.headers !== void 0)
      this.headers = { ...options.headers };
  }
  /** Status-first convenience constructor for HTTP handlers. */
  static http(status, code, message, options = {}) {
    return new _AppError(code, message, { ...options, status });
  }
};
function isAppError(error) {
  if (error instanceof AppError)
    return true;
  if (!error || typeof error !== "object")
    return false;
  const candidate = error;
  return candidate[APP_ERROR_SYMBOL] === true && typeof candidate.code === "string" && typeof candidate.status === "number" && typeof candidate.message === "string";
}
function invariant(condition, code, message, statusOrOptions = 400, details) {
  if (!condition) {
    const opts = typeof statusOrOptions === "number" ? { status: statusOrOptions, ...details !== void 0 ? { details } : {} } : statusOrOptions;
    throw new AppError(code, message, opts);
  }
}

// packages/worker-core/dist/esm/scrub.js
var DEFAULT_FRAGMENT_LEN = 6;
var MIN_FRAGMENT_FLOOR = 4;
var DEFAULT_REPLACEMENT = "[redacted]";
var SENSITIVE_KEY_RE = /^(password|passwd|passphrase|secret|token|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|apiKey|api_key|authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|x-auth-token|x-csrf-token|x-pigeon-csrf|cookie|set-cookie|client_assertion|clientAssertion|assertion|subjectToken|subject_token|client_secret|clientSecret|privateKey|private_key|signingKey|signing_key|encryptionKey|encryption_key|dpop|ciphertext|tokenHash|token_hash)$/i;
var SENSITIVE_HEADER_SET = /* @__PURE__ */ new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "dpop",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-pigeon-csrf",
  "x-amz-security-token",
  "x-secret"
]);
var SENSITIVE_QUERY_RE = /^(access_token|refresh_token|id_token|token|api_key|apikey|key|password|passwd|passphrase|secret|sig|signature|code|client_secret|assertion|auth|dpop)$/i;
var KEY_START = "(?<![A-Za-z0-9_.-])";
var TOKEN_START = "(?<![A-Za-z0-9])";
var ENV_KEYS = [
  "api[_-]?key",
  "access[_-]?key",
  "secret[_-]?key",
  "private[_-]?key",
  "account[_-]?key",
  "signing[_-]?key",
  "encryption[_-]?key",
  "access[_-]?token",
  "auth[_-]?token",
  "refresh[_-]?token",
  "id[_-]?token",
  "session[_-]?token",
  "bearer[_-]?token",
  "client[_-]?secret",
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "credentials?"
].join("|");
var KV_VALUE = `("[^"\\n]*"|'[^'\\n]*'|(?!\\[redacted)[^\\s"',;&]{3,})`;
var KEY_VALUE_RE = new RegExp(`${KEY_START}([_.-]*(?:(?:[A-Za-z0-9]+[_.-]+)+(?:${ENV_KEYS}|pwd)|${ENV_KEYS}))(["']?)([ \\t]*[:=][ \\t]*)${KV_VALUE}`, "gi");
var CLI_FLAG_RE = new RegExp(`${KEY_START}(--?(?:[A-Za-z0-9]+[_-]+)*(?:password|passwd|pass|passphrase|token|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key))(=|[ \\t]+)${KV_VALUE}`, "gi");
var EMAIL_RE = /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
function collectSecretParts(secrets, includeUrlEncoded) {
  const parts = /* @__PURE__ */ new Set();
  const add = (value) => {
    if (value.length < MIN_FRAGMENT_FLOOR)
      return;
    parts.add(value);
    const jsonInner = JSON.stringify(value).slice(1, -1);
    if (jsonInner !== value && jsonInner.length >= MIN_FRAGMENT_FLOOR) {
      parts.add(jsonInner);
    }
    if (includeUrlEncoded && value.length >= DEFAULT_FRAGMENT_LEN) {
      try {
        const encoded = encodeURIComponent(value);
        if (encoded !== value)
          parts.add(encoded);
      } catch {
      }
    }
  };
  const walkLeaves = (value, seen2) => {
    if (typeof value === "string") {
      add(value);
      return;
    }
    if (!value || typeof value !== "object")
      return;
    if (seen2.has(value))
      return;
    seen2.add(value);
    if (Array.isArray(value)) {
      for (const item of value)
        walkLeaves(item, seen2);
      return;
    }
    for (const v of Object.values(value))
      walkLeaves(v, seen2);
  };
  const seen = /* @__PURE__ */ new WeakSet();
  const visitTop = (item) => {
    if (Array.isArray(item)) {
      for (const child of item)
        visitTop(child);
      return;
    }
    if (typeof item !== "string" || !item)
      return;
    let parsed;
    try {
      parsed = JSON.parse(item);
    } catch {
      parsed = void 0;
    }
    if (parsed && typeof parsed === "object") {
      walkLeaves(parsed, seen);
    } else {
      add(item);
    }
  };
  for (const item of secrets)
    visitTop(item);
  return [...parts];
}
function scrubKnownPatterns(input, replacement, options) {
  let out = input.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, replacement).replace(/\b(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key|x-auth-token|x-csrf-token|x-pigeon-csrf|dpop|cookie|set-cookie)\s*:\s*[^\r\n"']+/gi, `$1: ${replacement}`).replace(/\b(Bearer|DPoP)\s+[^\s"'<>]+/gi, `$1 ${replacement}`).replace(/\b(Basic)\s+(?=[A-Za-z0-9._~+/=-]*[0-9+/=]|[A-Za-z0-9._~+/=-]{24,})[A-Za-z0-9._~+/=-]{12,}/gi, `$1 ${replacement}`).replace(/((?:https?|wss?|ftp):\/\/)([^/\s:?#@]+:)?[^/\s?#@]+@/gi, `$1${replacement}@`).replace(/([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|key|password|passwd|passphrase|secret|sig|signature|code|client_secret|assertion|auth|dpop)=)[^&#\s"'<>]+/gi, `$1${replacement}`).replace(/((?:AccountKey|SharedAccessKey|SharedAccessSignature)[ \t]*=[ \t]*)[^;\s"']+/gi, `$1${replacement}`).replace(/https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+/g, `https://hooks.slack.com/${replacement}`).replace(new RegExp(`${TOKEN_START}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}sk-ant-(?:api|oat|admin)[A-Za-z0-9_-]{8,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}sk-or-v1-[A-Za-z0-9_-]{8,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}sk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}AIza[0-9A-Za-z_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}ya29\\.[0-9A-Za-z_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}GOCSPX-[0-9A-Za-z_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}gl(?:pat|dt|rt|ptt|cbt|oas|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}GR1348941[A-Za-z0-9_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`, "g"), replacement).replace(new RegExp(`${TOKEN_START}whsec_[A-Za-z0-9+/=]{16,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}xox[abposre]-[A-Za-z0-9-]{10,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}xapp-\\d-[A-Za-z0-9-]{10,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}npm_[A-Za-z0-9]{36,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}(?:pypi-[A-Za-z0-9_-]{50,}|dckr_pat_[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,})`, "g"), replacement).replace(new RegExp(`${TOKEN_START}prk_(?:data|owner)_[A-Za-z0-9_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}prw_[A-Za-z0-9_-]{20,}`, "g"), replacement).replace(new RegExp(`${TOKEN_START}pgn_v1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+`, "g"), replacement);
  if (options.maskKeyValues) {
    const maskVal = (v) => v.startsWith('"') ? `"${replacement}"` : v.startsWith("'") ? `'${replacement}'` : replacement;
    out = out.replace(KEY_VALUE_RE, (_m, key, quote, sep, val) => `${key}${quote}${sep}${maskVal(val)}`).replace(CLI_FLAG_RE, (_m, flag, sep, val) => `${flag}${sep}${maskVal(val)}`);
  }
  if (options.maskEmails) {
    out = out.replace(EMAIL_RE, replacement);
  }
  return out;
}
function scrubSecrets(text, secrets = [], options = {}) {
  const fragmentLen = Math.max(MIN_FRAGMENT_FLOOR, options.minFragmentLength ?? DEFAULT_FRAGMENT_LEN);
  const replacement = options.replacement ?? DEFAULT_REPLACEMENT;
  const maskPatterns = options.maskPatterns ?? true;
  const includeUrlEncoded = options.includeUrlEncoded ?? true;
  const rawText = String(text ?? "");
  if (!rawText)
    return "";
  const base = maskPatterns ? scrubKnownPatterns(rawText, replacement, {
    maskKeyValues: options.maskKeyValues ?? false,
    maskEmails: options.maskEmails ?? false
  }) : rawText;
  const parts = collectSecretParts(secrets, includeUrlEncoded);
  if (!base || parts.length === 0)
    return base;
  const hidden = new Uint8Array(base.length);
  for (const part of parts) {
    if (part.length < fragmentLen) {
      for (let idx = base.indexOf(part); idx !== -1; idx = base.indexOf(part, idx + 1)) {
        hidden.fill(1, idx, idx + part.length);
      }
      continue;
    }
    const windows = /* @__PURE__ */ new Set();
    for (let i = 0; i + fragmentLen <= part.length; i++) {
      windows.add(part.slice(i, i + fragmentLen));
    }
    for (let i = 0; i + fragmentLen <= base.length; i++) {
      if (windows.has(base.slice(i, i + fragmentLen))) {
        hidden.fill(1, i, i + fragmentLen);
      }
    }
  }
  let out = "";
  let cleanStart = 0;
  let inRedacted = false;
  for (let i = 0; i < base.length; i++) {
    if (hidden[i]) {
      if (!inRedacted) {
        if (i > cleanStart)
          out += base.slice(cleanStart, i);
        out += replacement;
        inRedacted = true;
      }
    } else if (inRedacted) {
      cleanStart = i;
      inRedacted = false;
    }
  }
  if (!inRedacted && cleanStart < base.length) {
    out += base.slice(cleanStart);
  }
  return out;
}
function scrubReplyText(text, secrets = [], options = {}) {
  return scrubSecrets(text, secrets, { ...options, minFragmentLength: 12 });
}
function redactValue(value, secrets = [], options = {}) {
  const replacement = options.replacement ?? DEFAULT_REPLACEMENT;
  const active = /* @__PURE__ */ new WeakSet();
  const walk = (item) => {
    if (item === null || item === void 0)
      return item;
    if (typeof item === "string")
      return scrubSecrets(item, secrets, options);
    if (typeof item === "number" || typeof item === "boolean")
      return item;
    if (typeof item === "bigint")
      return item.toString();
    if (typeof item === "function" || typeof item === "symbol")
      return void 0;
    if (item instanceof Date)
      return item.toISOString();
    if (item instanceof Uint8Array)
      return `[Uint8Array(${item.byteLength})]`;
    if (item instanceof Error) {
      return {
        name: item.name,
        message: scrubSecrets(item.message, secrets, options)
      };
    }
    if (typeof item !== "object")
      return item;
    if (active.has(item))
      return "[circular]";
    active.add(item);
    try {
      if (Array.isArray(item)) {
        return item.map((child) => child === void 0 ? null : walk(child));
      }
      const out = {};
      const seenKeys = /* @__PURE__ */ new Set();
      for (const [rawKey, child] of Object.entries(item)) {
        if (child === void 0)
          continue;
        const safeKey = scrubSecrets(rawKey, secrets, options);
        if (seenKeys.has(safeKey)) {
          throw new AppError("REDACTION_KEY_COLLISION", "Key collision after redaction.", {
            status: 500,
            expose: false
          });
        }
        seenKeys.add(safeKey);
        out[safeKey] = SENSITIVE_KEY_RE.test(rawKey) ? replacement : walk(child);
      }
      return out;
    } finally {
      active.delete(item);
    }
  };
  return walk(value);
}
function redactHeaders(headers, secrets = [], extraSensitiveHeaders = [], options = {}) {
  const replacement = options.replacement ?? DEFAULT_REPLACEMENT;
  const sensitive = new Set(SENSITIVE_HEADER_SET);
  for (const name of extraSensitiveHeaders) {
    const clean = String(name || "").trim().toLowerCase();
    if (clean)
      sensitive.add(clean);
  }
  const out = {};
  const setEntry = (rawName, rawVal) => {
    const name = rawName.trim().toLowerCase();
    if (!name)
      return;
    if (sensitive.has(name)) {
      out[name] = replacement;
      return;
    }
    const scrubbed = scrubSecrets(rawVal, secrets, options);
    out[name] = name in out ? `${out[name]}, ${scrubbed}` : scrubbed;
  };
  if (headers instanceof Headers) {
    headers.forEach((value, key) => setEntry(key, value));
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        setEntry(String(pair[0]), String(pair[1]));
      }
    }
    return out;
  }
  if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      if (value === void 0)
        continue;
      if (Array.isArray(value)) {
        for (const item of value)
          setEntry(key, String(item));
      } else {
        setEntry(key, String(value));
      }
    }
  }
  return out;
}
function redactUrl(input, secrets = [], extraSensitiveParams = [], options = {}) {
  const replacement = options.replacement ?? DEFAULT_REPLACEMENT;
  const raw = input instanceof URL ? input.toString() : String(input ?? "");
  if (!raw)
    return "";
  const extraSet = new Set(extraSensitiveParams.map((p) => p.trim().toLowerCase()).filter(Boolean));
  try {
    const parsed = new URL(raw);
    const hadCredentials = Boolean(parsed.username || parsed.password);
    parsed.username = "";
    parsed.password = "";
    const entries = [...parsed.searchParams.entries()];
    if (entries.length > 0) {
      const rebuilt = new URLSearchParams();
      for (const [k, v] of entries) {
        if (SENSITIVE_QUERY_RE.test(k) || extraSet.has(k.toLowerCase())) {
          rebuilt.append(k, replacement);
        } else {
          rebuilt.append(k, scrubSecrets(v, secrets, options));
        }
      }
      parsed.search = rebuilt.toString();
    }
    let formatted = parsed.toString();
    const encodedReplacement = encodeURIComponent(replacement);
    if (encodedReplacement !== replacement) {
      formatted = formatted.replaceAll(encodedReplacement, replacement);
    }
    if (hadCredentials) {
      formatted = formatted.replace(/^([a-z][a-z0-9+.-]*:\/\/)/i, `$1${replacement}@`);
    }
    return scrubSecrets(formatted, secrets, options);
  } catch {
    return scrubSecrets(raw, secrets, options);
  }
}
function scrubError(error, secrets = [], options = {}) {
  if (isAppError(error)) {
    const cleanDetails = error.details === void 0 ? void 0 : redactValue(error.details, secrets, options);
    const cleanHeaders = error.headers === void 0 ? void 0 : redactHeaders(error.headers, secrets, [], options);
    const cleanCause = error.cause !== void 0 ? scrubError(error.cause, secrets, options) : void 0;
    const clean2 = new AppError(error.code, scrubSecrets(error.message, secrets, options), {
      status: error.status,
      expose: error.expose,
      ...cleanDetails !== void 0 ? { details: cleanDetails } : {},
      ...cleanHeaders !== void 0 ? { headers: cleanHeaders } : {},
      ...cleanCause !== void 0 ? { cause: cleanCause } : {}
    });
    if (typeof error.stack === "string") {
      clean2.stack = scrubSecrets(error.stack, secrets, options);
    }
    return clean2;
  }
  const rawMsg = error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
  const cause = error instanceof Error && error.cause !== void 0 ? scrubError(error.cause, secrets, options) : void 0;
  const clean = new Error(scrubSecrets(rawMsg, secrets, options), cause !== void 0 ? { cause } : void 0);
  clean.name = error instanceof Error && typeof error.name === "string" ? error.name : "Error";
  if (error instanceof Error && typeof error.stack === "string") {
    clean.stack = scrubSecrets(error.stack, secrets, options);
  }
  return clean;
}

// packages/worker-core/dist/esm/errors.js
function toErrorPayload(error, options = {}) {
  const secrets = options.secrets ?? [];
  const shape = options.shape ?? "nested";
  const internalMessage = options.defaultInternalMessage ?? "An internal error occurred.";
  const headers = {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8"
  };
  if (options.headers) {
    const extra = new Headers(options.headers);
    extra.forEach((v, k) => {
      headers[k.toLowerCase()] = scrubSecrets(v, secrets);
    });
  }
  let status = 500;
  let code = "INTERNAL";
  let message = internalMessage;
  let details;
  if (isAppError(error)) {
    const clean = scrubError(error, secrets);
    status = clean.status;
    code = clean.code;
    if (clean.headers) {
      for (const [k, v] of Object.entries(redactHeaders(clean.headers, secrets))) {
        headers[k.toLowerCase()] = v;
      }
    }
    if (clean.expose) {
      message = clean.message;
      details = clean.details;
    } else {
      options.onInternalError?.({
        ...options.requestId !== void 0 ? { requestId: options.requestId } : {},
        name: clean.name,
        message: clean.message.slice(0, 500),
        ...clean.stack ? { stack: clean.stack.slice(0, 2e3) } : {}
      });
    }
  } else {
    const clean = scrubError(error, secrets);
    options.onInternalError?.({
      ...options.requestId !== void 0 ? { requestId: options.requestId } : {},
      name: clean.name,
      message: clean.message.slice(0, 500),
      ...clean.stack ? { stack: clean.stack.slice(0, 2e3) } : {}
    });
  }
  const body = shape === "flat" ? {
    error: code,
    message,
    ...details !== void 0 ? { details } : {},
    ...options.requestId !== void 0 ? { requestId: options.requestId } : {}
  } : {
    error: {
      code,
      message,
      ...details !== void 0 ? { details } : {},
      ...options.requestId !== void 0 ? { requestId: options.requestId } : {}
    }
  };
  return { status, headers, body };
}
function toErrorResponse(error, options = {}) {
  const { status, headers, body } = toErrorPayload(error, options);
  return new Response(JSON.stringify(body), { status, headers });
}

// packages/worker-core/dist/esm/egress.js
var RESERVED_DNS_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "localdomain",
  "lan",
  "home",
  "corp",
  "intranet",
  "private",
  "arpa",
  "onion",
  "invalid",
  "test"
];
var RESERVED_EXACT_HOSTS = /* @__PURE__ */ new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "instance-data",
  "kubernetes.default",
  "kubernetes.default.svc"
]);
var DNS_LABEL_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
var PREFIX_GLOB_RE = /^\*-([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;
function parseIpv4Literal(host) {
  if (!host || host.endsWith("."))
    return null;
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4)
    return null;
  const nums = [];
  for (const part of parts) {
    if (!part)
      return null;
    let radix = 10;
    let digits = part;
    if (/^0x/i.test(part)) {
      radix = 16;
      digits = part.slice(2);
      if (digits === "") {
        nums.push(0);
        continue;
      }
      if (!/^[0-9a-f]+$/i.test(digits))
        return null;
    } else if (part.length > 1 && part.startsWith("0")) {
      radix = 8;
      digits = part.slice(1);
      if (!/^[0-7]+$/.test(digits))
        return null;
    } else if (!/^[0-9]+$/.test(digits)) {
      return null;
    }
    const parsed = Number.parseInt(digits, radix);
    if (!Number.isSafeInteger(parsed) || parsed < 0)
      return null;
    nums.push(parsed);
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] > 255)
      return null;
  }
  const last = nums[nums.length - 1];
  const maxLast = 256 ** (5 - nums.length);
  if (last >= maxLast)
    return null;
  let ipv4 = last;
  for (let i = 0; i < nums.length - 1; i++) {
    ipv4 += nums[i] * 256 ** (3 - i);
  }
  return ipv4 >>> 0;
}
function isPrivateOrReservedIpv4Int(ip) {
  const a = ip >>> 24 & 255;
  const b = ip >>> 16 & 255;
  const c = ip >>> 8 & 255;
  if (a === 0)
    return true;
  if (a === 10)
    return true;
  if (a === 100 && b >= 64 && b <= 127)
    return true;
  if (a === 127)
    return true;
  if (ip === 2822734096)
    return true;
  if (a === 169 && b === 254)
    return true;
  if (a === 172 && b >= 16 && b <= 31)
    return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2))
    return true;
  if (a === 192 && b === 88 && c === 99)
    return true;
  if (a === 192 && b === 168)
    return true;
  if (a === 198 && (b === 18 || b === 19))
    return true;
  if (a === 198 && b === 51 && c === 100)
    return true;
  if (a === 203 && b === 0 && c === 113)
    return true;
  if (a >= 224)
    return true;
  return false;
}
function parseIpv6Hextets(raw) {
  const clean = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean || clean.includes("%"))
    return null;
  let ipPart = clean;
  let embeddedHextets = null;
  if (clean.includes(".")) {
    const lastColon = clean.lastIndexOf(":");
    if (lastColon < 0)
      return null;
    const v4Str = clean.slice(lastColon + 1);
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4Str))
      return null;
    const octets = v4Str.split(".").map(Number);
    if (octets.some((o) => o < 0 || o > 255))
      return null;
    embeddedHextets = [octets[0] << 8 | octets[1], octets[2] << 8 | octets[3]];
    ipPart = clean.slice(0, lastColon);
    if (ipPart.endsWith(":"))
      ipPart += "";
  }
  const halves = ipPart.split("::");
  if (halves.length > 2)
    return null;
  const parseSide = (side) => {
    if (!side)
      return [];
    const parts = side.split(":");
    const out = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part))
        return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right)
    return null;
  const totalExplicit = left.length + right.length + (embeddedHextets ? 2 : 0);
  const missing = 8 - totalExplicit;
  if (halves.length === 1 ? missing !== 0 : missing < 1)
    return null;
  return [
    ...left,
    ...new Array(missing).fill(0),
    ...right,
    ...embeddedHextets ?? []
  ];
}
function isPrivateOrReservedIpv6Hextets(h) {
  const h0 = h[0];
  const h1 = h[1];
  const h2 = h[2];
  if ((h0 & 57344) !== 8192)
    return true;
  if (h0 === 8194)
    return true;
  if (h0 === 16383 && h1 < 4096)
    return true;
  if (h0 === 8193) {
    if (h1 === 0)
      return true;
    if (h1 === 2 && h2 === 0)
      return true;
    if (h1 === 3512)
      return true;
    if (h1 >= 16 && h1 <= 47)
      return true;
  }
  return false;
}
function isPrivateOrReservedIp(ip) {
  const clean = String(ip ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!clean)
    return true;
  if (clean.includes(":")) {
    const hextets = parseIpv6Hextets(clean);
    return hextets === null || isPrivateOrReservedIpv6Hextets(hextets);
  }
  const v4 = parseIpv4Literal(clean);
  return v4 === null || isPrivateOrReservedIpv4Int(v4);
}
function isPrivateOrReservedHost(host) {
  const raw = String(host ?? "").trim();
  if (!raw || /[\s\\/%?#\x00-\x1f\x7f]/.test(raw))
    return true;
  const bracketed = raw.startsWith("[") && raw.endsWith("]");
  const clean = raw.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!clean)
    return true;
  if (bracketed || clean.includes(":")) {
    const hextets = parseIpv6Hextets(clean);
    return hextets === null || isPrivateOrReservedIpv6Hextets(hextets);
  }
  const ipv4 = parseIpv4Literal(clean);
  if (ipv4 !== null) {
    return isPrivateOrReservedIpv4Int(ipv4);
  }
  if (RESERVED_EXACT_HOSTS.has(clean))
    return true;
  const labels = clean.split(".");
  if (labels.length < 2)
    return true;
  if (!labels.every((l) => DNS_LABEL_RE.test(l)))
    return true;
  const tld = labels[labels.length - 1];
  if (/^[0-9]+$/.test(tld) || /^0x[0-9a-f]+$/i.test(tld))
    return true;
  if (RESERVED_DNS_SUFFIXES.includes(tld))
    return true;
  if (labels.includes("localhost"))
    return true;
  return false;
}
function mergeAllowedHosts(base, extra) {
  const seen = /* @__PURE__ */ new Set();
  for (const list of [base, extra ?? []]) {
    for (const entry of list) {
      const clean = String(entry || "").trim().toLowerCase();
      if (clean)
        seen.add(clean);
    }
  }
  return [...seen];
}
function isHostAllowed(host, allowedHosts, options = {}) {
  const normalized = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized)
    return false;
  return allowedHosts.some((rawRule) => {
    const rule = String(rawRule || "").trim().toLowerCase();
    if (!rule)
      return false;
    if (rule === normalized)
      return true;
    if (rule.startsWith("**.")) {
      const suffix = rule.slice(2);
      const root = rule.slice(3);
      return normalized.endsWith(suffix) && normalized !== root;
    }
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(1);
      const root = rule.slice(2);
      if (!normalized.endsWith(suffix) || normalized === root)
        return false;
      const prefix = normalized.slice(0, -suffix.length);
      return options.multiLevelWildcard ? prefix.length > 0 : !prefix.includes(".");
    }
    const prefixMatch = PREFIX_GLOB_RE.exec(rule);
    if (prefixMatch) {
      const tail = `-${prefixMatch[1]}`;
      if (!normalized.endsWith(tail))
        return false;
      const head = normalized.slice(0, -tail.length);
      return /^[a-z0-9-]+$/.test(head);
    }
    return false;
  });
}
function requirePublicHttps(input, options = {}) {
  const raw = input instanceof URL ? input.toString() : String(input ?? "");
  if (!raw || /[\s\\\x00-\x1f\x7f]/.test(raw) || /^https?:\/\/[^/?#]*@/i.test(raw)) {
    throw new AppError("INVALID_URL", "Invalid or credential-bearing URL.", { status: 422 });
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError("INVALID_URL", "Invalid URL.", { status: 422 });
  }
  const allowedPorts = options.allowedPorts ?? ["443"];
  invariant(url.protocol === "https:" && !url.username && !url.password && (!url.port || allowedPorts.includes(url.port)), "INVALID_URL", "Only credential-free HTTPS on port 443 is allowed.", 422);
  if (options.allowQuery === false) {
    invariant(!url.search && !raw.includes("?"), "INVALID_URL", "URL must not contain a query string.", 422);
  }
  if (!options.allowFragment) {
    invariant(!url.hash && !raw.includes("#"), "INVALID_URL", "URL must not contain a fragment.", 422);
  }
  const host = url.hostname.toLowerCase();
  invariant(!host.endsWith("."), "EGRESS_DENIED", "Trailing-dot hostnames are prohibited.", 403);
  const bareHost = host.replace(/^\[|\]$/g, "");
  const isIpLiteral = host.startsWith("[") || parseIpv4Literal(bareHost) !== null;
  if (isIpLiteral) {
    invariant(options.allowIpLiterals === true, "EGRESS_DENIED", "Literal IP destinations are prohibited.", 403);
    invariant(!isPrivateOrReservedIp(bareHost), "EGRESS_DENIED", "Private, loopback, and reserved IP destinations are prohibited.", 403);
  } else {
    invariant(!isPrivateOrReservedHost(host), "EGRESS_DENIED", "Private, loopback, and internal destinations are prohibited.", 403);
  }
  if (options.allowedHosts !== void 0) {
    invariant(isHostAllowed(host, options.allowedHosts, {
      ...options.multiLevelWildcard !== void 0 ? { multiLevelWildcard: options.multiLevelWildcard } : {}
    }), "EGRESS_DENIED", `Host ${host} is not in the egress allowlist.`, 403);
  }
  return url;
}
async function readBoundedBytes(stream, maxBytes, errorCode = "UPSTREAM_SIZE") {
  if (!stream)
    return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (; ; ) {
      const { value, done } = await reader.read();
      if (done)
        break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => void 0);
        throw new AppError(errorCode, `Response exceeded size limit (${maxBytes} bytes).`, {
          status: errorCode === "BODY_TOO_LARGE" ? 413 : 502
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
async function readBoundedText(stream, maxBytes, options = {}) {
  const bytes = await readBoundedBytes(stream, maxBytes, options.errorCode);
  try {
    return new TextDecoder("utf-8", { fatal: options.fatalUtf8 ?? false }).decode(bytes);
  } catch {
    throw new AppError("INVALID_ENCODING", "Payload is not valid UTF-8.", { status: 400 });
  }
}
function composeSignal(timeoutMs, callerSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal)
    return { signal: timeoutSignal, cleanup: () => void 0 };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([callerSignal, timeoutSignal]), cleanup: () => void 0 };
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (callerSignal.aborted || timeoutSignal.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => void 0 };
  }
  callerSignal.addEventListener("abort", abort, { once: true });
  timeoutSignal.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener("abort", abort);
      timeoutSignal.removeEventListener("abort", abort);
    }
  };
}
async function boundedFetch(url, init = {}, options = {}) {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 3e4;
  const fetcher = options.fetchImpl ?? fetch;
  const secrets = options.secrets ?? [];
  const target = options.validateUrl === false ? url.toString() : requirePublicHttps(url, {
    ...options.allowedHosts !== void 0 ? { allowedHosts: options.allowedHosts } : {},
    ...options.allowQuery !== void 0 ? { allowQuery: options.allowQuery } : {},
    ...options.allowFragment !== void 0 ? { allowFragment: options.allowFragment } : {},
    ...options.allowIpLiterals !== void 0 ? { allowIpLiterals: options.allowIpLiterals } : {},
    ...options.allowedPorts !== void 0 ? { allowedPorts: options.allowedPorts } : {},
    ...options.multiLevelWildcard !== void 0 ? { multiLevelWildcard: options.multiLevelWildcard } : {}
  }).toString();
  const { signal, cleanup } = composeSignal(timeoutMs, options.signal ?? init.signal ?? null);
  let response;
  try {
    if (signal.aborted) {
      throw signal.reason ?? new Error("Request aborted");
    }
    response = await fetcher(target, {
      ...init,
      redirect: "manual",
      signal
    });
  } catch (error) {
    cleanup();
    if (error instanceof AppError)
      throw scrubError(error, secrets);
    const reason = error instanceof Error ? error.message : "Network error";
    throw scrubError(new AppError("UPSTREAM_NETWORK", `Upstream request failed: ${reason}`, { status: 502 }), secrets);
  }
  try {
    if (response.type === "opaqueredirect" || response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => void 0);
      throw new AppError("UPSTREAM_REDIRECT", `Upstream redirected (HTTP ${response.status}); redirects are not followed.`, { status: 502, details: { upstreamStatus: response.status } });
    }
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())) {
      const declared = Number(contentLengthHeader.trim());
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => void 0);
        throw new AppError("UPSTREAM_SIZE", `Upstream response exceeded size limit (${maxBytes} bytes).`, {
          status: 502
        });
      }
    }
    const bytes = await readBoundedBytes(response.body, maxBytes, "UPSTREAM_SIZE");
    const text = new TextDecoder().decode(bytes);
    return { response, bytes, text };
  } catch (error) {
    if (error instanceof AppError)
      throw scrubError(error, secrets);
    throw scrubError(new AppError("UPSTREAM_STREAM", "Failed while reading upstream response stream.", { status: 502 }), secrets);
  } finally {
    cleanup();
  }
}

// packages/worker-core/dist/esm/crypto.js
var encoder = new TextEncoder();
var utf8Fatal = new TextDecoder("utf-8", { fatal: true });
var B64_ENCODE_CHUNK = 3 * 8192;
var B64_DECODE_CHUNK = 4 * 8192;
var KID_RE = /^[A-Za-z0-9_-]{1,64}$/;
var HEX_RE = /^[0-9a-f]+$/i;
var HEX_256_RE = /^[0-9a-f]{64}$/i;
var ENVELOPE_VERSION = "v1";
function toUint8Array(input) {
  if (typeof input === "string") {
    const encoded = encoder.encode(input);
    const out2 = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    out2.set(encoded);
    return out2;
  }
  if (input instanceof ArrayBuffer) {
    const out2 = new Uint8Array(new ArrayBuffer(input.byteLength));
    out2.set(new Uint8Array(input));
    return out2;
  }
  const out = new Uint8Array(new ArrayBuffer(input.byteLength));
  out.set(input);
  return out;
}
function toBufferSource(bytes) {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes;
  }
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}
function toHex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, "0");
  }
  return out;
}
function fromHex(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
    throw new AppError("INVALID_ENCODING", "Invalid hexadecimal string.", { status: 400 });
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
function toBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const parts = [];
  for (let i = 0; i < view.length; i += B64_ENCODE_CHUNK) {
    parts.push(btoa(String.fromCharCode(...view.subarray(i, i + B64_ENCODE_CHUNK))));
  }
  return parts.join("");
}
function fromBase64(text) {
  if (typeof text !== "string") {
    throw new AppError("INVALID_ENCODING", "Invalid base64 string.", { status: 400 });
  }
  const normalized = text.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(normalized) || normalized.length % 4 === 1) {
    throw new AppError("INVALID_ENCODING", "Invalid base64 encoding.", { status: 400 });
  }
  const parts = [];
  let total = 0;
  try {
    for (let i = 0; i < normalized.length; i += B64_DECODE_CHUNK) {
      const slice = normalized.slice(i, i + B64_DECODE_CHUNK);
      const binary = atob(slice);
      const part = new Uint8Array(binary.length);
      for (let j = 0; j < binary.length; j++)
        part[j] = binary.charCodeAt(j);
      parts.push(part);
      total += part.length;
    }
  } catch {
    throw new AppError("INVALID_ENCODING", "Malformed base64 encoding.", { status: 400 });
  }
  if (parts.length === 0)
    return new Uint8Array(0);
  if (parts.length === 1)
    return parts[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
function toBase64Url(bytes) {
  return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function fromBase64Url(text, options = {}) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new AppError("INVALID_ENCODING", "Invalid base64url encoding.", { status: 400 });
  }
  const bytes = fromBase64(text);
  if (options.strict !== false && toBase64Url(bytes) !== text) {
    throw new AppError("INVALID_ENCODING", "Non-canonical base64url encoding.", { status: 400 });
  }
  return bytes;
}
function randomBytes(length) {
  invariant(Number.isInteger(length) && length >= 0 && length <= 65536, "INVALID_ARGUMENT", "Byte length must be an integer between 0 and 65536.", 400);
  return crypto.getRandomValues(new Uint8Array(length));
}
function randomToken(byteLength = 32) {
  return toBase64Url(randomBytes(byteLength));
}
function randomHex(byteLength = 16) {
  return toHex(randomBytes(byteLength));
}
async function sha256(input) {
  const bytes = toUint8Array(input);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}
async function sha256Hex(input) {
  return toHex(await sha256(input));
}
async function sha256Base64Url(input) {
  return toBase64Url(await sha256(input));
}
function timingSafeEqual(a, b) {
  if (typeof a !== "string" && !(a instanceof Uint8Array) && !(a instanceof ArrayBuffer) || typeof b !== "string" && !(b instanceof Uint8Array) && !(b instanceof ArrayBuffer)) {
    return false;
  }
  const left = typeof a === "string" ? encoder.encode(a) : a instanceof ArrayBuffer ? new Uint8Array(a) : a;
  const right = typeof b === "string" ? encoder.encode(b) : b instanceof ArrayBuffer ? new Uint8Array(b) : b;
  const nativeEqual = crypto.subtle.timingSafeEqual;
  if (typeof nativeEqual === "function" && left.byteLength === right.byteLength) {
    return nativeEqual.call(crypto.subtle, toBufferSource(left), toBufferSource(right));
  }
  const maxLen = Math.max(left.byteLength, right.byteLength);
  let diff = left.byteLength ^ right.byteLength;
  for (let i = 0; i < maxLen; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}
function parse256BitKeyBytes(material) {
  if (material instanceof Uint8Array || material instanceof ArrayBuffer) {
    const view = material instanceof ArrayBuffer ? new Uint8Array(material) : material;
    invariant(view.byteLength === 32, "KEY_CONFIG", "AES-256 key material must be exactly 32 bytes.", 503);
    return toBufferSource(view);
  }
  if (typeof material === "string") {
    const trimmed = material.trim();
    if (HEX_256_RE.test(trimmed)) {
      return toBufferSource(fromHex(trimmed));
    }
    try {
      const stripped = trimmed.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
      const decoded = fromBase64Url(stripped, { strict: true });
      if (decoded.byteLength === 32)
        return toBufferSource(decoded);
    } catch {
    }
  }
  throw new AppError("KEY_CONFIG", "Key material must be 32 bytes (64 hex chars, 32-byte base64/base64url, or Uint8Array(32)).", { status: 503 });
}
function normalizeMaterialBytes(material) {
  if (typeof material === "string") {
    invariant(material.length > 0, "KEY_CONFIG", "Key material must be non-empty.", 503);
    return toUint8Array(material);
  }
  const bytes = toUint8Array(material);
  invariant(bytes.byteLength > 0, "KEY_CONFIG", "Key material must be non-empty.", 503);
  return bytes;
}
async function hkdfDeriveBits(ikm, options = {}) {
  const bits = options.bits ?? 256;
  invariant(Number.isInteger(bits) && bits >= 8 && bits % 8 === 0, "KEY_CONFIG", "HKDF bits must be a positive multiple of 8.", 500);
  const baseKey = await crypto.subtle.importKey("raw", normalizeMaterialBytes(ikm), "HKDF", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits({
    name: "HKDF",
    hash: "SHA-256",
    salt: options.salt !== void 0 ? toUint8Array(options.salt) : new Uint8Array(new ArrayBuffer(0)),
    info: options.info !== void 0 ? toUint8Array(options.info) : new Uint8Array(new ArrayBuffer(0))
  }, baseKey, bits);
  return new Uint8Array(derived);
}
async function hkdfDeriveAesKey(ikm, options = {}) {
  const baseKey = await crypto.subtle.importKey("raw", normalizeMaterialBytes(ikm), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: options.salt !== void 0 ? toUint8Array(options.salt) : new Uint8Array(new ArrayBuffer(0)),
    info: options.info !== void 0 ? toUint8Array(options.info) : new Uint8Array(new ArrayBuffer(0))
  }, baseKey, { name: "AES-GCM", length: 256 }, false, [...options.usages ?? ["encrypt", "decrypt"]]);
}
async function hkdfDeriveHmacKey(ikm, options = {}) {
  const baseKey = await crypto.subtle.importKey("raw", normalizeMaterialBytes(ikm), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({
    name: "HKDF",
    hash: "SHA-256",
    salt: options.salt !== void 0 ? toUint8Array(options.salt) : new Uint8Array(new ArrayBuffer(0)),
    info: options.info !== void 0 ? toUint8Array(options.info) : new Uint8Array(new ArrayBuffer(0))
  }, baseKey, { name: "HMAC", hash: "SHA-256", length: 256 }, false, [...options.usages ?? ["sign", "verify"]]);
}
async function importHmacKey(key, usage) {
  if (typeof CryptoKey !== "undefined" && key instanceof CryptoKey) {
    return key;
  }
  const bytes = normalizeMaterialBytes(key);
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}
async function hmacSignBytes(key, data) {
  const cryptoKey = await importHmacKey(key, "sign");
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, toUint8Array(data));
  return new Uint8Array(sig);
}
async function hmacSign(key, data, options = {}) {
  const bytes = await hmacSignBytes(key, data);
  const format = options.format ?? "hex";
  if (format === "base64url")
    return toBase64Url(bytes);
  if (format === "base64")
    return toBase64(bytes);
  return toHex(bytes);
}
function decodeHmacSignature(signature, format) {
  if (signature instanceof Uint8Array) {
    return signature.byteLength === 32 ? signature : null;
  }
  if (typeof signature !== "string" || !signature)
    return null;
  try {
    if (format === "hex" || format === "auto" && HEX_256_RE.test(signature)) {
      if (!HEX_256_RE.test(signature))
        return null;
      return fromHex(signature);
    }
    if (format === "base64url") {
      const bytes = fromBase64Url(signature, { strict: true });
      return bytes.byteLength === 32 ? bytes : null;
    }
    if (format === "base64") {
      const bytes = fromBase64(signature);
      return bytes.byteLength === 32 ? bytes : null;
    }
    if (format === "auto") {
      const stripped = signature.replace(/=+$/, "");
      if (/^[A-Za-z0-9_-]+$/.test(stripped)) {
        const bytes2 = fromBase64Url(stripped, { strict: true });
        return bytes2.byteLength === 32 ? bytes2 : null;
      }
      const bytes = fromBase64(signature);
      return bytes.byteLength === 32 ? bytes : null;
    }
  } catch {
    return null;
  }
  return null;
}
async function hmacVerify(key, data, signature, options = {}) {
  const sigBytes = decodeHmacSignature(signature, options.format ?? "auto");
  if (!sigBytes)
    return false;
  const payload = toUint8Array(data);
  const sigBuf = toBufferSource(sigBytes);
  const keys = Array.isArray(key) ? key : [key];
  let matched = false;
  for (const k of keys) {
    const imported = await importHmacKey(k, "verify");
    if (await crypto.subtle.verify("HMAC", imported, sigBuf, payload)) {
      matched = true;
    }
  }
  return matched;
}
async function deriveKeyId(key) {
  const raw = parse256BitKeyBytes(key);
  return (await hmacSign(raw, "vibernt:kid:v1", { format: "hex" })).slice(0, 16);
}
function buildEnvelopeAad(kid, callerAad) {
  const header = encoder.encode(`${ENVELOPE_VERSION}:${kid}:`);
  const extra = callerAad === void 0 ? new Uint8Array(0) : typeof callerAad === "string" ? encoder.encode(callerAad) : callerAad;
  const out = new Uint8Array(new ArrayBuffer(header.byteLength + extra.byteLength));
  out.set(header, 0);
  out.set(extra, header.byteLength);
  return out;
}
function isKeyEntry(value) {
  return typeof value === "object" && value !== null && !(value instanceof Uint8Array) && !(value instanceof ArrayBuffer) && "key" in value && "kid" in value;
}
function isKeyringInstance(value) {
  return typeof value === "object" && value !== null && "sealBytes" in value && "openBytes" in value;
}
function isKeyringConfig(value) {
  return typeof value === "object" && value !== null && !(value instanceof Uint8Array) && !(value instanceof ArrayBuffer) && "active" in value;
}
function parseSlot(entry) {
  if (isKeyEntry(entry)) {
    invariant(typeof entry.kid === "string" && KID_RE.test(entry.kid), "KEY_CONFIG", "Key ID (kid) must match /^[A-Za-z0-9_-]{1,64}$/.", 503);
    return {
      explicitKid: entry.kid,
      rawBytes: parse256BitKeyBytes(entry.key),
      cachedKid: entry.kid
    };
  }
  return {
    explicitKid: null,
    rawBytes: parse256BitKeyBytes(entry)
  };
}
function inspectEnvelope(envelope) {
  if (typeof envelope !== "string")
    return null;
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION)
    return null;
  const kid = parts[1];
  if (!KID_RE.test(kid))
    return null;
  try {
    const iv = fromBase64Url(parts[2], { strict: true });
    const ct = fromBase64Url(parts[3], { strict: true });
    if (iv.byteLength !== 12 || ct.byteLength < 16)
      return null;
    return {
      version: parts[0],
      kid,
      ivLength: iv.byteLength,
      ciphertextLength: ct.byteLength
    };
  } catch {
    return null;
  }
}
function createKeyring(config) {
  const normalized = isKeyringConfig(config) ? config : { active: config };
  const activeSlot = parseSlot(normalized.active);
  const prevRaw = typeof normalized.previous === "string" ? normalized.previous.split(",").map((s) => s.trim()).filter(Boolean) : normalized.previous ?? [];
  const slots = [activeSlot, ...prevRaw.map(parseSlot)];
  const resolveKid = async (slot) => {
    if (slot.cachedKid !== void 0)
      return slot.cachedKid;
    slot.cachedKid = await deriveKeyId(slot.rawBytes);
    return slot.cachedKid;
  };
  const getEncryptKey = async (slot) => {
    if (!slot.encryptKey) {
      slot.encryptKey = await crypto.subtle.importKey("raw", slot.rawBytes, "AES-GCM", false, ["encrypt"]);
    }
    return slot.encryptKey;
  };
  const getDecryptKey = async (slot) => {
    if (!slot.decryptKey) {
      slot.decryptKey = await crypto.subtle.importKey("raw", slot.rawBytes, "AES-GCM", false, ["decrypt"]);
    }
    return slot.decryptKey;
  };
  let resolvedMapPromise = null;
  const getKidMap = () => {
    if (!resolvedMapPromise) {
      resolvedMapPromise = (async () => {
        const map = /* @__PURE__ */ new Map();
        for (const slot of slots) {
          const kid = await resolveKid(slot);
          if (!map.has(kid))
            map.set(kid, slot);
        }
        return map;
      })();
    }
    return resolvedMapPromise;
  };
  const keyring = {
    async activeKid() {
      return resolveKid(activeSlot);
    },
    async kids() {
      return [...(await getKidMap()).keys()];
    },
    async sealBytes(plaintext, options = {}) {
      const kid = await resolveKid(activeSlot);
      if (options.kid !== void 0 && options.kid !== kid) {
        throw new AppError("KEY_CONFIG", `Requested active kid "${options.kid}" does not match active key "${kid}".`, {
          status: 503
        });
      }
      const key = await getEncryptKey(activeSlot);
      const iv = toBufferSource(randomBytes(12));
      const data = toUint8Array(plaintext);
      const additionalData = buildEnvelopeAad(kid, options.aad);
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, data));
      return `${ENVELOPE_VERSION}.${kid}.${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;
    },
    async openBytes(envelope, options = {}) {
      if (typeof envelope !== "string") {
        throw new AppError("INVALID_ENVELOPE", "Sealed envelope must be a string.", { status: 400 });
      }
      const parts = envelope.split(".");
      if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
        throw new AppError("INVALID_ENVELOPE", "Malformed sealed envelope.", { status: 400 });
      }
      const kid = parts[1];
      if (!KID_RE.test(kid)) {
        throw new AppError("INVALID_ENVELOPE", "Malformed sealed key identifier.", { status: 400 });
      }
      const iv = fromBase64Url(parts[2], { strict: true });
      const ciphertext = fromBase64Url(parts[3], { strict: true });
      if (iv.byteLength !== 12 || ciphertext.byteLength < 16) {
        throw new AppError("INVALID_ENVELOPE", "Malformed sealed IV or ciphertext.", { status: 400 });
      }
      const map = await getKidMap();
      const slot = map.get(kid);
      if (!slot) {
        throw new AppError("KEY_UNAVAILABLE", `Envelope sealed under unknown key "${kid}".`, {
          status: 503,
          details: { kid }
        });
      }
      const key = await getDecryptKey(slot);
      const additionalData = buildEnvelopeAad(kid, options.aad);
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: toBufferSource(iv), additionalData }, key, toBufferSource(ciphertext));
        return new Uint8Array(plain);
      } catch {
        throw new AppError("DECRYPT_FAILED", "Unable to decrypt or authenticate sealed envelope.", {
          status: 400
        });
      }
    },
    async seal(plaintext, options = {}) {
      invariant(typeof plaintext === "string", "INVALID_ARGUMENT", "Plaintext must be a string.", 400);
      return keyring.sealBytes(encoder.encode(plaintext), options);
    },
    async open(envelope, options = {}) {
      const bytes = await keyring.openBytes(envelope, options);
      try {
        return utf8Fatal.decode(bytes);
      } catch {
        throw new AppError("DECRYPT_FAILED", "Decrypted payload is not valid UTF-8.", { status: 400 });
      }
    },
    async sealJson(value, options = {}) {
      const json = JSON.stringify(value);
      invariant(json !== void 0, "INVALID_ARGUMENT", "Value is not JSON serializable.", 400);
      return keyring.seal(json, options);
    },
    async openJson(envelope, options = {}) {
      const text = await keyring.open(envelope, options);
      try {
        return JSON.parse(text);
      } catch {
        throw new AppError("DECRYPT_FAILED", "Decrypted payload is not valid JSON.", { status: 400 });
      }
    }
  };
  return keyring;
}
function resolveKeyring(keyOrRing) {
  return isKeyringInstance(keyOrRing) ? keyOrRing : createKeyring(keyOrRing);
}
function seal(keyOrRing, plaintext, options) {
  return resolveKeyring(keyOrRing).seal(plaintext, options);
}
function open(keyOrRing, envelope, options) {
  return resolveKeyring(keyOrRing).open(envelope, options);
}
function sealBytes(keyOrRing, plaintext, options) {
  return resolveKeyring(keyOrRing).sealBytes(plaintext, options);
}
function openBytes(keyOrRing, envelope, options) {
  return resolveKeyring(keyOrRing).openBytes(envelope, options);
}
function sealJson(keyOrRing, value, options) {
  return resolveKeyring(keyOrRing).sealJson(value, options);
}
function openJson(keyOrRing, envelope, options) {
  return resolveKeyring(keyOrRing).openJson(envelope, options);
}

// packages/worker-core/dist/esm/canonical.js
function compareUtf16(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function compareCodePointSlow(a, b) {
  const x = [...a];
  const y = [...b];
  const len = Math.min(x.length, y.length);
  for (let i = 0; i < len; i++) {
    const d = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
    if (d !== 0)
      return d;
  }
  return x.length - y.length;
}
function compareCodePoint(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y)
      continue;
    if ((x & 63488) === 55296 || (y & 63488) === 55296) {
      return compareCodePointSlow(a, b);
    }
    return x - y;
  }
  return a.length - b.length;
}
function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function canonicalJson(value, options = {}) {
  const keyComparator = options.keyOrder === "codePoint" ? compareCodePoint : compareUtf16;
  const allowBigInt = options.allowBigInt ?? false;
  const maxDepth = options.maxDepth ?? 64;
  const active = /* @__PURE__ */ new WeakSet();
  const encode = (raw, depth) => {
    if (depth > maxDepth) {
      throw new AppError("JSON_DEPTH", `Canonical JSON exceeded max depth of ${maxDepth}.`, { status: 422 });
    }
    let item = raw;
    if (item && typeof item === "object" && typeof item.toJSON === "function") {
      item = item.toJSON();
    }
    if (item === null)
      return "null";
    switch (typeof item) {
      case "boolean":
        return item ? "true" : "false";
      case "number":
        if (!Number.isFinite(item)) {
          throw new AppError("INVALID_JSON_VALUE", "Non-finite numbers (NaN, Infinity) are not JSON compliant.", {
            status: 422
          });
        }
        return Object.is(item, -0) ? "0" : JSON.stringify(item);
      case "bigint":
        if (!allowBigInt) {
          throw new AppError("INVALID_JSON_VALUE", "BigInt values are not JSON compliant.", { status: 422 });
        }
        return item.toString();
      case "string":
        return JSON.stringify(item);
      case "object": {
        if (active.has(item)) {
          throw new AppError("CIRCULAR_JSON", "Circular reference in canonical JSON.", { status: 422 });
        }
        active.add(item);
        try {
          if (Array.isArray(item)) {
            const parts = [];
            for (let i = 0; i < item.length; i++) {
              const el = item[i];
              parts.push(el === void 0 ? "null" : encode(el, depth + 1));
            }
            return `[${parts.join(",")}]`;
          }
          if (!isPlainObject(item)) {
            throw new AppError("INVALID_JSON_VALUE", "Canonical JSON only supports plain objects and arrays.", {
              status: 422
            });
          }
          const entries = Object.entries(item).filter(([, v]) => v !== void 0);
          entries.sort(([a], [b]) => keyComparator(a, b));
          return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${encode(v, depth + 1)}`).join(",")}}`;
        } finally {
          active.delete(item);
        }
      }
      default:
        throw new AppError("INVALID_JSON_VALUE", `Value of type ${typeof item} is not JSON serializable.`, {
          status: 422
        });
    }
  };
  return encode(value, 0);
}
async function canonicalSha256(value, options = {}) {
  const canonical = canonicalJson(value, options);
  const format = options.format ?? "hex";
  if (format === "base64url") {
    return toBase64Url(await sha256(canonical));
  }
  const hex = await sha256Hex(canonical);
  return format === "sha256" ? `sha256:${hex}` : hex;
}

// packages/worker-core/dist/esm/index.js
var WORKER_CORE_VERSION = "0.1.0";
export {
  APP_ERROR_SYMBOL,
  AppError,
  WORKER_CORE_VERSION,
  boundedFetch,
  canonicalJson,
  canonicalSha256,
  createKeyring,
  deriveKeyId,
  fromBase64,
  fromBase64Url,
  fromHex,
  hkdfDeriveAesKey,
  hkdfDeriveBits,
  hkdfDeriveHmacKey,
  hmacSign,
  hmacSignBytes,
  hmacVerify,
  inspectEnvelope,
  invariant,
  isAppError,
  isHostAllowed,
  isPrivateOrReservedHost,
  isPrivateOrReservedIp,
  mergeAllowedHosts,
  open,
  openBytes,
  openJson,
  randomBytes,
  randomHex,
  randomToken,
  readBoundedBytes,
  readBoundedText,
  redactHeaders,
  redactUrl,
  redactValue,
  requirePublicHttps,
  scrubError,
  scrubReplyText,
  scrubSecrets,
  seal,
  sealBytes,
  sealJson,
  sha256,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqual,
  toBase64,
  toBase64Url,
  toErrorPayload,
  toErrorResponse,
  toHex
};
