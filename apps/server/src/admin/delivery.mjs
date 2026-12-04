// All four outboxes share an admin view; only diagnostic fields leave this module, bounded to 200 rows.
const MAX_EVENTS = 200;
const OUTBOXES = [
    ['logout_outbox', 'client_id', 'human_logout'],
    ['agent_revocation_outbox', 'app_id', 'agent_revocation'],
    ['user_event_outbox', 'client_id', 'user_event'],
    ['workspace_event_outbox', 'client_id', 'workspace_event']
];
export async function clientDelivery(env, clientId) {
    const [rows, counts] = await Promise.all([
        Promise.all(OUTBOXES.map(([table, col, kind]) =>
            env.DB.prepare(`SELECT id,? AS kind,created,delivery_state,last_error
                FROM ${table} WHERE ${col}=? AND delivered_at IS NULL ORDER BY created DESC,id DESC LIMIT ?`)
                .bind(kind, clientId, MAX_EVENTS).all())),
        Promise.all(OUTBOXES.map(([table, col]) =>
            env.DB.prepare(`SELECT sum(CASE WHEN delivery_state!='expired' THEN 1 ELSE 0 END) AS undelivered,
                sum(CASE WHEN delivery_state='expired' THEN 1 ELSE 0 END) AS expired
                FROM ${table} WHERE ${col}=? AND delivered_at IS NULL`).bind(clientId).first()))
    ]);
    const events = rows.flatMap(r => r.results)
        .sort((a, b) => b.created - a.created || b.id.localeCompare(a.id))
        .slice(0, MAX_EVENTS);
    return {
        counts: {
            undelivered: counts.reduce((sum, r) => sum + (r?.undelivered ?? 0), 0),
            expired: counts.reduce((sum, r) => sum + (r?.expired ?? 0), 0)
        },
        events
    };
}
