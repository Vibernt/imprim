-- Outbox exponential backoff tracking for all four back-channel outboxes.
ALTER TABLE logout_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE logout_outbox ADD COLUMN next_attempt_at INTEGER;
ALTER TABLE logout_outbox ADD COLUMN last_attempt_at INTEGER;
ALTER TABLE agent_revocation_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_revocation_outbox ADD COLUMN next_attempt_at INTEGER;
ALTER TABLE agent_revocation_outbox ADD COLUMN last_attempt_at INTEGER;
ALTER TABLE user_event_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_event_outbox ADD COLUMN next_attempt_at INTEGER;
ALTER TABLE user_event_outbox ADD COLUMN last_attempt_at INTEGER;
ALTER TABLE workspace_event_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workspace_event_outbox ADD COLUMN next_attempt_at INTEGER;
ALTER TABLE workspace_event_outbox ADD COLUMN last_attempt_at INTEGER;
