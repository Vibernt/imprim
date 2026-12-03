export const realmName = env => env.REALM?.branding?.name || env.REALM?.display_name || 'Identity';

// A request asks once whether there is a second registered app, only when an unnamed app needs a label.
const multipleApps = new WeakMap();
export async function appName(env, { id, branding }) {
    const { name } = typeof branding === 'string' ? JSON.parse(branding) : branding || {};
    if (name?.trim()) return name;
    let multiple = multipleApps.get(env);
    if (!multiple) {
        multiple = env.DB.prepare('SELECT 1 FROM clients WHERE realm_id=? LIMIT 1 OFFSET 1').bind(env.REALM.id).first();
        multipleApps.set(env, multiple);
    }
    return await multiple ? id : realmName(env);
}

export function appInitial(env, name) {
    const label = name.trim();
    const realm = realmName(env).trim();
    const prefix = realm.replace(/\s*(?:\([^()]*\)|\[[^\[\]]*\])\s*$/, '');
    const rest = prefix && label.toLowerCase() !== realm.toLowerCase() && label.toLowerCase().startsWith(prefix.toLowerCase() + ' ') ? label.slice(prefix.length).trim() : label;
    return Array.from(rest)[0]?.toUpperCase() || '';
}
