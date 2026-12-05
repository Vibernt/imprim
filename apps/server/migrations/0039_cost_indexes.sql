-- Partial covering outbox dispatch indexes, retention sweep indexes, and admin user pagination index.
CREATE INDEX IF NOT EXISTS logout_outbox_pending_id ON logout_outbox(delivered_at, id, delivery_state, queued_at, next_attempt_at, created) WHERE delivered_at IS NULL AND delivery_state!='expired';
CREATE INDEX IF NOT EXISTS agent_revocation_outbox_pending_id ON agent_revocation_outbox(delivered_at, id, delivery_state, queued_at, next_attempt_at, created) WHERE delivered_at IS NULL AND delivery_state!='expired';
CREATE INDEX IF NOT EXISTS user_event_outbox_pending_id ON user_event_outbox(delivered_at, id, delivery_state, queued_at, next_attempt_at, created) WHERE delivered_at IS NULL AND delivery_state!='expired';
CREATE INDEX IF NOT EXISTS workspace_event_outbox_pending_id ON workspace_event_outbox(delivered_at, id, delivery_state, queued_at, next_attempt_at, created) WHERE delivered_at IS NULL AND delivery_state!='expired';
CREATE INDEX IF NOT EXISTS workspace_invitations_revoked ON workspace_invitations(revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS workspace_invitations_accepted ON workspace_invitations(accepted_at) WHERE accepted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS signup_requests_decided_retention ON signup_requests(decided_at) WHERE status!='pending' AND decided_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS signup_requests_verified_retention ON signup_requests(verified_at) WHERE status!='pending' AND decided_at IS NULL;
CREATE INDEX IF NOT EXISTS seen_devices_last_seen ON seen_devices(last_seen, user_id, device_hash);
CREATE INDEX IF NOT EXISTS users_realm_id ON users(realm_id, id DESC);
