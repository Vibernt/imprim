import { realmId } from '../realms/realm.mjs';

// Run only once the sign-in has built its response with the new session cookies.
export async function continueSession(env, previous, session) {
    if (!previous || previous.user_id !== session.user_id || previous.hash === session.hash) return false;

    const now = Date.now();
    const oldLive = 'hash=? AND sid=? AND user_id=? AND expires_at>?';
    const oldArgs = [previous.hash, previous.sid, previous.user_id, now];
    const newLive = `EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.hash=? AND s.sid=? AND s.user_id=? AND s.expires_at>?
        AND u.realm_id=? AND u.status='active' AND u.merged_into IS NULL)`;
    const newArgs = [session.hash, session.sid, session.user_id, now, realmId(env)];

    // Move dependent rows before the cascade. The delete frees the unique sid and its changes() gates the update.
    const repoint = ['access_tokens', 'codes', 'agent_codes'].map(table => env.DB.prepare(`UPDATE ${table}
        SET session_hash=? WHERE session_hash=? AND EXISTS(SELECT 1 FROM sessions WHERE ${oldLive}) AND ${newLive}`)
        .bind(session.hash, previous.hash, ...oldArgs, ...newArgs));
    const results = await env.DB.batch([
        ...repoint,
        env.DB.prepare(`DELETE FROM sessions WHERE ${oldLive} AND ${newLive}`).bind(...oldArgs, ...newArgs),
        env.DB.prepare('UPDATE sessions SET sid=? WHERE hash=? AND changes()=1').bind(previous.sid, session.hash)
    ]);
    return results.at(-1).meta.changes === 1;
}
