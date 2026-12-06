# `@vibernt/worker-core` (`v0.1.0`)

Zero-dependency WinterTC security, egress, secret-scrubbing, crypto, canonical hashing, and error primitives for Cloudflare Workers (`no_nodejs_compat`) and Node 22+.

## Modules

- **`@vibernt/worker-core/egress`** — `requirePublicHttps`, `isPrivateOrReservedHost`, `isPrivateOrReservedIp`, `isHostAllowed`, `mergeAllowedHosts`, `boundedFetch`, `readBoundedBytes`, `readBoundedText`.
- **`@vibernt/worker-core/scrub`** — `scrubSecrets`, `scrubReplyText`, `scrubError`, `redactHeaders`, `redactUrl`, `redactValue`.
- **`@vibernt/worker-core/crypto`** — `createKeyring`, `deriveKeyId`, `seal`, `open`, `sealBytes`, `openBytes`, `sealJson`, `openJson`, `inspectEnvelope`, `hkdfDeriveBits`, `hkdfDeriveAesKey`, `hkdfDeriveHmacKey`, `hmacSign`, `hmacSignBytes`, `hmacVerify`, `sha256`, `sha256Hex`, `sha256Base64Url`, `timingSafeEqual`, `randomBytes`, `randomToken`, `randomHex`, `toHex`, `fromHex`, `toBase64`, `fromBase64`, `toBase64Url`, `fromBase64Url`.
- **`@vibernt/worker-core/canonical`** — `canonicalJson`, `canonicalSha256`.
- **`@vibernt/worker-core/errors`** — `AppError`, `isAppError`, `invariant`, `toErrorPayload`, `toErrorResponse`.

## Quick Start

```ts
import {
  boundedFetch,
  canonicalSha256,
  createKeyring,
  requirePublicHttps,
  scrubSecrets,
  toErrorResponse,
} from '@vibernt/worker-core';

const url = requirePublicHttps('https://api.example.com/v1/webhooks', {
  allowedHosts: ['api.example.com'],
});

const ring = createKeyring({
  active: env.ENCRYPTION_KEY,
  previous: env.ENCRYPTION_KEYS_PREVIOUS,
});
const sealed = await ring.seal('secret-token', { aad: 'ws_123' });
const opened = await ring.open(sealed, { aad: 'ws_123' });

const hash = await canonicalSha256({ workspace: 'ws_123', ok: true });
```

See the root [API Reference](../../docs/API.md) and [Migration Guide](../../docs/MIGRATION.md).
