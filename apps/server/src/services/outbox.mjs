import { invariant } from '../lib/errors.mjs';
import { realmId } from '../realms/realm.mjs';
import { expireBacklog } from './outbox-expiry.mjs';
const DISPATCH_BATCH = 100, DISPATCH_CAP = 500;
// These table/type pairs are internal constants, never request input.
export async function dispatchOutbox(env, table, type, maxRows = DISPATCH_CAP) {
    invariant(['logout_outbox','agent_revocation_outbox','user_event_outbox','workspace_event_outbox'].includes(table), 'outbox_config', 'Unknown outbox.', 503);
    const now = Date.now(), cutoff = now - 60000;
    await expireBacklog(env, table, now, maxRows);
    let after = '', processed = 0;
    // Page through due rows up to the per-tick cap so one stuck RP cannot exhaust Worker subrequests.
    while (processed < maxRows) {
        const limit = Math.min(DISPATCH_BATCH, maxRows - processed);
        const { results } = await env.DB.prepare(`SELECT id FROM ${table}
            WHERE delivered_at IS NULL AND delivery_state!='expired'
              AND (queued_at IS NULL OR queued_at<=?)
              AND (next_attempt_at IS NULL OR next_attempt_at<=?)
              AND id>?
            ORDER BY id LIMIT ?`).bind(cutoff, now, after, limit).all();
        if (!results.length) return;
        const hasBatch = typeof env.LOGOUT_QUEUE?.sendBatch === 'function';
        invariant(hasBatch || typeof env.LOGOUT_QUEUE?.send === 'function', 'queue_config', 'LOGOUT_QUEUE is required; events remain in the durable outbox.', 503);
        let sentIds = [];
        if (hasBatch) {
            await env.LOGOUT_QUEUE.sendBatch(results.map(row => ({ body: { type, event_id: row.id } })));
            sentIds = results.map(row => row.id);
        } else {
            const sent = await Promise.allSettled(results.map(async row => {
                await env.LOGOUT_QUEUE.send({ type, event_id: row.id });
                return row.id;
            }));
            sentIds = sent.filter(result => result.status === 'fulfilled').map(result => result.value);
            if (sentIds.length) {
                await env.DB.prepare(`UPDATE ${table} SET queued_at=? WHERE id IN (SELECT value FROM json_each(?))`)
                    .bind(Date.now(), JSON.stringify(sentIds)).run();
            }
            const failed = sent.find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
        }
        if (hasBatch && sentIds.length) {
            await env.DB.prepare(`UPDATE ${table} SET queued_at=? WHERE id IN (SELECT value FROM json_each(?))`)
                .bind(Date.now(), JSON.stringify(sentIds)).run();
        }
        processed += results.length;
        after = results.at(-1).id;
        if (results.length < limit) return;
    }
}
// Queue one new event from a user request. Failures leave it for the cron dispatcher; the request never waits on
// the system-wide backlog (S13).
export function queueEvent(env, ctx, table, type, id) {
    invariant(['logout_outbox','agent_revocation_outbox','user_event_outbox','workspace_event_outbox'].includes(table), 'outbox_config', 'Unknown outbox.', 503);
    if (!id) return;
    ctx?.waitUntil((async () => {
        invariant(typeof env.LOGOUT_QUEUE?.send === 'function', 'queue_config', 'LOGOUT_QUEUE is required.', 503);
        await env.LOGOUT_QUEUE.send({ type, event_id: id });
        await env.DB.prepare(`UPDATE ${table} SET queued_at=? WHERE id=? AND queued_at IS NULL`).bind(Date.now(), id).run();
    })().catch(error => console.error(JSON.stringify({ type: 'event_queue_deferred', table, code: error?.code || 'queue_failed' }))));
}
export async function deliveryStatus(env) {
    const realm = realmId(env);
    const pending = "o.delivered_at IS NULL AND o.delivery_state!='expired'";
    const queues = [['logout_outbox', 'client_id'], ['agent_revocation_outbox', 'app_id'],
        ['user_event_outbox', 'client_id'], ['workspace_event_outbox', 'client_id']];
    const from = (table, key) => `FROM ${table} o JOIN clients c ON c.id=o.${key} WHERE c.realm_id=? AND ${pending}`;
    const [human, agent, user, workspace, missing] = await Promise.all([
        ...queues.map(([table, key]) => env.DB.prepare(`SELECT count(*) AS pending,min(o.created) AS oldest ${from(table, key)}`).bind(realm).first()),
        env.DB.prepare(queues.map(([table, key]) => `SELECT c.id AS client_id ${from(table, key)} AND nullif(c.backchannel_uri,'') IS NULL`)
            .join(' UNION ') + ' ORDER BY client_id').bind(...queues.map(() => realm)).all()
    ]);
    return { human, agent, user_events: user, workspace_events: workspace, clients_missing_backchannel: missing.results.map(row => row.client_id) };
}

export async function dispatchDeliveries(env) {
    const results = await Promise.allSettled([
        dispatchOutbox(env, 'logout_outbox', 'human_logout'),
        dispatchOutbox(env, 'agent_revocation_outbox', 'agent_revocation'),
        dispatchOutbox(env, 'user_event_outbox', 'user_event'),
        dispatchOutbox(env, 'workspace_event_outbox', 'workspace_event')
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
}
