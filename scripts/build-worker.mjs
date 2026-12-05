import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
// Explicit dependency order keeps the vendored artifact deterministic and dependency-free.
const modules = ['crypto', 'storage', 'session', 'oidc', 'backchannel', 'mcp', 'workspaces', 'index'];
const sources = await Promise.all(modules.map(name => readFile(new URL(`../packages/imprim-worker/${name}.mjs`, import.meta.url), 'utf8')));
const body = sources.map((source, index) => {
    const withoutImports = source.replace(/^import[\s\S]*?from '\.\/[^']+';\n/gm, '');
    return index === modules.length - 1 ? withoutImports : withoutImports.replace(/^export /gm, '');
}).join('\n');
const { version } = JSON.parse(await readFile(new URL('../packages/imprim-worker/package.json', import.meta.url), 'utf8'));
const sha256 = createHash('sha256').update(body).digest('hex');
await mkdir(new URL('../dist/', import.meta.url), { recursive: true });
await writeFile(new URL('../dist/imprim-worker.mjs', import.meta.url), `// imprim-worker ${version} body-sha256 ${sha256}\n${body}`);

const rawTypes = await readFile(new URL('../packages/imprim-worker/index.d.ts', import.meta.url), 'utf8');
const vendoredTypes = rawTypes.replace(/from '\.\.\/imprim-client\/index\.d\.ts';/, "from './imprim-client.mjs';");
const typesSha256 = createHash('sha256').update(vendoredTypes).digest('hex');
await writeFile(new URL('../dist/imprim-worker.d.mts', import.meta.url), `// imprim-worker ${version} types-sha256 ${typesSha256}\n${vendoredTypes}`);
console.log(`Built imprim-worker ${version} ${sha256} (types ${typesSha256})`);
