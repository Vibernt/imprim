import { cleanDeliveryHistory, cleanRetentionHistory } from './retention.mjs';
import { dispatchDeliveries } from './outbox.mjs';
import { deliverLogout } from '../oidc/backchannel.mjs';
import { deliverRevocation } from '../agents/revocation.mjs';
import { keySweep } from '../oidc/keys.mjs';
import { recordDeliveryError } from './outbox-expiry.mjs';
import { cleanExpiredAppSessions } from '../oidc/app-sessions.mjs';
import { deliverUserEvent } from './user-events.mjs';
import { deliverWorkspaceEvent } from '../workspaces/delivery.mjs';
import { REGISTRATION_IDLE_MS } from '../agents/registration.mjs';
import { configuredRealms, realmEnv } from '../realms/realm.mjs';
import { expireSignupRequests } from '../workspaces/signup-requests.mjs';
export async function scheduled(env, event = null) {
    // Delivery is independent of key maintenance: a bad sealing key must not stop enqueueing.
    const results = await Promise.allSettled([dispatchDeliveries(env), maintain(env, event)]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
}
async function maintain(env, event = null) {
    // When invoked by a Cloudflare cron tick (scheduledTime present), run short-lived expiry + key sweeps every 15 min
    // and 30d/90d/400d retention sweeps hourly. Direct calls without scheduledTime run all maintenance passes.
    const scheduledTime = typeof event?.scheduledTime === 'number' ? event.scheduledTime : null;
    const minute = scheduledTime === null ? 0 : Math.floor(scheduledTime / 60000) % 60;
    const runQuarterHourly = scheduledTime === null || minute % 15 === 0;
    const runHourly = scheduledTime === null || minute === 0;
    if (!runQuarterHourly && !runHourly) return;
    // Each realm rotates its own ring; one realm's bad key never stops another's sweep.
    const sweeps = await Promise.allSettled((await configuredRealms(env)).map(realm => keySweep(realmEnv(env, realm))));
    const now = Date.now();
    const expiryTables = ['magic_links', 'oauth_states', 'auth_requests', 'codes', 'access_tokens', 'consumed_codes', 'sessions', 'invitations', 'rate_limits', 'agent_codes', 'agent_metadata_cache', 'agent_consumed_codes', 'agent_assertions', 'webauthn_challenges', 'email_changes', 'dpop_proofs'];
    await env.DB.batch([
        ...expiryTables.map(table =>
            env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE expires_at<=? LIMIT 5000)`).bind(now)),
        // Retain expired device codes for a day so pollers receive expired_token after the sweep.
        env.DB.prepare('DELETE FROM agent_devices WHERE rowid IN (SELECT rowid FROM agent_devices WHERE expires_at<=? LIMIT 5000)').bind(now - 86400000),
        env.DB.prepare('DELETE FROM trusted_devices WHERE rowid IN (SELECT rowid FROM trusted_devices WHERE expires_at<=? LIMIT 5000)').bind(now),
        env.DB.prepare('DELETE FROM mfa_factors WHERE rowid IN (SELECT rowid FROM mfa_factors WHERE confirmed=0 AND created<=? LIMIT 5000)').bind(now - 3600000)
    ]);
    if (runHourly) {
        await cleanDeliveryHistory(env, now);
        await cleanRetentionHistory(env, now);
        await cleanExpiredAppSessions(env, now);
        await expireSignupRequests(env, now);
        // An unused self-registration goes after 30 days, but never while a grant made with it is live: a person who uses
        // an assistant once a month would otherwise find it unable to refresh.
        await env.DB.prepare(`DELETE FROM agent_clients WHERE last_used<=? AND NOT EXISTS(SELECT 1 FROM agent_grants g
            WHERE g.client_id=agent_clients.id AND g.revoked_at IS NULL AND g.expires_at>?)`).bind(now - REGISTRATION_IDLE_MS, now).run();
        await sweepGrants(env, now);
    }
    const failed = sweeps.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
}
export const SPENT_REFRESH_KEEP_MS = 7 * 86400000, ENDED_GRANT_KEEP_MS = 30 * 86400000, AUDIT_RETENTION_MS = 400 * 86400000;
// Bounded growth (S5): spent refresh tokens keep reuse detection for a week; ended grants stay listed at /account/agents for
// 30 days; audit rows are kept 400 days (the migration's trigger refuses younger deletes). Each pass is batched.
export async function sweepGrants(env, now = Date.now()) {
    await env.DB.prepare(`DELETE FROM agent_refresh_tokens WHERE rowid IN (SELECT rowid FROM agent_refresh_tokens
        WHERE spent_at IS NOT NULL AND spent_at<=? LIMIT 5000)`).bind(now - SPENT_REFRESH_KEEP_MS).run();
    const endedCutoff = now - ENDED_GRANT_KEEP_MS;
    const [revoked, expired] = await env.DB.batch([
        env.DB.prepare('SELECT id FROM agent_grants WHERE revoked_at IS NOT NULL AND revoked_at<=? LIMIT 500').bind(endedCutoff),
        env.DB.prepare('SELECT id FROM agent_grants WHERE expires_at<=? LIMIT 500').bind(endedCutoff)
    ]);
    const ended = [...new Set([...revoked.results, ...expired.results].map(row => row.id))].slice(0, 500);
    if (ended.length) {
        const ids = JSON.stringify(ended);
        await env.DB.batch([
            env.DB.prepare('DELETE FROM agent_devices WHERE grant_id IN (SELECT value FROM json_each(?))').bind(ids),
            env.DB.prepare('DELETE FROM agent_grants WHERE id IN (SELECT value FROM json_each(?))').bind(ids)
        ]);
    }
    await env.DB.prepare('DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE created<=? ORDER BY created,id LIMIT 5000)').bind(now - AUDIT_RETENTION_MS - 86400000).run();
}
const DELIVERY = {
    human_logout: ['logout_outbox', deliverLogout], agent_revocation: ['agent_revocation_outbox', deliverRevocation],
    user_event: ['user_event_outbox', deliverUserEvent], workspace_event: ['workspace_event_outbox', deliverWorkspaceEvent]
};
export async function queue(batch, env) {
    await Promise.allSettled(batch.messages.map(async message => {
        const route = DELIVERY[message.body?.type];
        if (!route) { message.retry({ delaySeconds: 3600 }); return; }
        try { await route[1](env, message); message.ack(); }
        catch (error) {
            // D1 next_attempt_at is the single retry scheduler: once backoff is recorded durably (clearing queued_at),
            // ack the queue message so failing RPs never trigger duplicate queue+cron deliveries or flood the DLQ.
            // Only a transient failure recording the error falls back to message.retry().
            try {
                await recordDeliveryError(env, route[0], message.body.event_id, error);
                message.ack();
            } catch (recordError) {
                console.error(JSON.stringify({ type: 'outbox_error_record_failed', table: route[0], code: recordError?.code || 'db_error' }));
                message.retry({ delaySeconds: 15 });
            }
        }
    }));
}
