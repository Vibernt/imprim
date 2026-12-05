import { invariant } from '../lib/errors.mjs';

export const deliveryWindowMs = 24 * 60 * 60 * 1000;
const tables = {
    logout_outbox: ['client_id','human_logout'], agent_revocation_outbox: ['app_id','agent_revocation'],
    user_event_outbox: ['client_id','user_event'], workspace_event_outbox: ['client_id','workspace_event']
};

export async function expireEvent(env, table, row, now = Date.now()) {
    const config = tables[table];
    invariant(config, 'outbox_config', 'Unknown outbox.', 503);
    if (row.delivery_state === 'expired') return true;
    if (row.delivered_at !== null || now - row.created < deliveryWindowMs) return false;
    const [clientColumn, kind] = config;
    const detail = JSON.stringify({ client_id: row[clientColumn], event_kind: kind, event_id: row.id });
    await env.DB.batch([
        env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
            SELECT 'backchannel_expired',NULL,?,?,?,(SELECT realm_id FROM clients WHERE id=?) FROM ${table}
            WHERE id=? AND delivered_at IS NULL AND delivery_state!='expired'`).bind(row[clientColumn], detail, now, row[clientColumn], row.id),
        env.DB.prepare(`UPDATE ${table} SET delivery_state='expired',last_error=coalesce(last_error,'Delivery window exceeded.')
            WHERE id=? AND delivered_at IS NULL AND delivery_state!='expired'`).bind(row.id)
    ]);
    return true;
}

export const backoffDelayMs = attempts => Math.min(3600000, 15000 * (2 ** Math.min(Math.max(0, attempts), 8)));

export async function expireBacklog(env, table, now = Date.now(), maxRows = 500) {
    const config = tables[table];
    invariant(config, 'outbox_config', 'Unknown outbox.', 503);
    const [clientColumn, kind] = config;
    let after = '', processed = 0;
    while (processed < maxRows) {
        const limit = Math.min(100, maxRows - processed);
        const { results } = await env.DB.prepare(`SELECT id FROM ${table}
            WHERE delivered_at IS NULL AND delivery_state!='expired' AND created<=? AND id>?
            ORDER BY id LIMIT ?`).bind(now - deliveryWindowMs, after, limit).all();
        if (!results.length) return;
        const ids = JSON.stringify(results.map(row => row.id));
        await env.DB.batch([
            env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
                SELECT 'backchannel_expired',NULL,o.${clientColumn},
                    json_object('client_id',o.${clientColumn},'event_kind',?,'event_id',o.id),
                    ?,(SELECT realm_id FROM clients WHERE id=o.${clientColumn})
                FROM ${table} o
                WHERE o.id IN (SELECT value FROM json_each(?))
                  AND o.delivered_at IS NULL AND o.delivery_state!='expired'
                ORDER BY o.id`).bind(kind, now, ids),
            env.DB.prepare(`UPDATE ${table} SET delivery_state='expired',last_error=coalesce(last_error,'Delivery window exceeded.')
                WHERE id IN (SELECT value FROM json_each(?))
                  AND delivered_at IS NULL AND delivery_state!='expired'`).bind(ids)
        ]);
        processed += results.length;
        after = results.at(-1).id;
        if (results.length < limit) return;
    }
}

export async function recordDeliveryError(env, table, id, error, now = Date.now()) {
    invariant(tables[table], 'outbox_config', 'Unknown outbox.', 503);
    const message = error?.code === 'backchannel_config' ? 'Client needs a current back-channel URI.'
        : error?.code === 'backchannel_failed' ? 'Back-channel endpoint refused delivery' + (error.httpStatus ? ` (HTTP ${error.httpStatus}).` : '.')
            : 'Back-channel delivery failed: ' + (error?.name === 'TimeoutError' ? 'timeout.' : 'network or signing error.');
    const row = await env.DB.prepare(`UPDATE ${table}
        SET last_error=?, last_attempt_at=?, queued_at=NULL, attempts=attempts+1,
            next_attempt_at=? + min(3600000, 15000 * (1 << min(attempts, 8)))
        WHERE id=? AND delivered_at IS NULL AND delivery_state!='expired'
        RETURNING attempts, next_attempt_at`).bind(message, now, now, id).first();
    if (!row) return null;
    return { attempts: row.attempts, nextAttemptAt: row.next_attempt_at, delayMs: Math.max(0, row.next_attempt_at - now) };
}
