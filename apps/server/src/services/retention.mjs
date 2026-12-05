// Thirty days after delivery allows incident review and delayed queue replay investigation.
// Audit rows remain append-only; pending deliveries are never removed by retention.
const deliveredRetentionMs = 30 * 86400000;
const longRetentionMs = 90 * 86400000;
const OUTBOXES = ['logout_outbox', 'agent_revocation_outbox', 'user_event_outbox', 'workspace_event_outbox'];
export async function cleanDeliveryHistory(env, now = Date.now()) {
    for (const table of OUTBOXES)
        await env.DB.prepare(`DELETE FROM ${table} WHERE id IN (
            SELECT id FROM ${table} WHERE delivered_at<? ORDER BY delivered_at,id LIMIT 500)`)
            .bind(now - deliveredRetentionMs).run();
    // All four outboxes clean up undelivered expired events 30 days after the 24-hour delivery window.
    for (const table of OUTBOXES)
        await env.DB.prepare(`DELETE FROM ${table} WHERE id IN (
            SELECT id FROM ${table} WHERE delivery_state='expired' AND created<=? ORDER BY created,id LIMIT 500)`)
            .bind(now - deliveredRetentionMs - 86400000).run();
}
export async function cleanRetentionHistory(env, now = Date.now()) {
    const cutoff30 = now - deliveredRetentionMs;
    const cutoff90 = now - longRetentionMs;
    await env.DB.batch([
        env.DB.prepare(`DELETE FROM machine_client_requests WHERE id IN (
            SELECT id FROM machine_client_requests WHERE expires_at<=? ORDER BY expires_at,id LIMIT 500)`).bind(cutoff30),
        env.DB.prepare('DELETE FROM workspace_invitations WHERE id IN (SELECT id FROM workspace_invitations WHERE expires_at<=? LIMIT 500)').bind(cutoff30),
        env.DB.prepare('DELETE FROM workspace_invitations WHERE id IN (SELECT id FROM workspace_invitations WHERE revoked_at IS NOT NULL AND revoked_at<=? LIMIT 500)').bind(cutoff30),
        env.DB.prepare('DELETE FROM workspace_invitations WHERE id IN (SELECT id FROM workspace_invitations WHERE accepted_at IS NOT NULL AND accepted_at<=? LIMIT 500)').bind(cutoff30),
        env.DB.prepare("DELETE FROM signup_requests WHERE id IN (SELECT id FROM signup_requests WHERE status!='pending' AND decided_at IS NOT NULL AND decided_at<=? LIMIT 500)").bind(cutoff90),
        env.DB.prepare("DELETE FROM signup_requests WHERE id IN (SELECT id FROM signup_requests WHERE status!='pending' AND decided_at IS NULL AND verified_at<=? LIMIT 500)").bind(cutoff90),
        // Retain at least one row per active user so someone returning after 90+ days still receives new-device alerts.
        env.DB.prepare(`DELETE FROM seen_devices WHERE rowid IN (
            SELECT d.rowid FROM seen_devices d
            WHERE d.last_seen<=?
              AND (EXISTS(SELECT 1 FROM seen_devices keep WHERE keep.user_id=d.user_id
                    AND (keep.last_seen>d.last_seen OR (keep.last_seen=d.last_seen AND keep.device_hash>d.device_hash)))
                   OR EXISTS(SELECT 1 FROM users u WHERE u.id=d.user_id AND u.status='deleted'))
            ORDER BY d.last_seen LIMIT 500)`).bind(cutoff90)
    ]);
}
