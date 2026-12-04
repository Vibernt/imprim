-- Snapshot authorization-time claims on codes so session continuation does not rewrite in-flight codes,
-- and allow one trusted-browser cookie to trust multiple apps in the same realm.
ALTER TABLE codes ADD COLUMN auth_time INTEGER;
ALTER TABLE codes ADD COLUMN amr TEXT;
ALTER TABLE codes ADD COLUMN mfa_at INTEGER;
ALTER TABLE codes ADD COLUMN method TEXT;
ALTER TABLE codes ADD COLUMN google_hd TEXT;
ALTER TABLE codes ADD COLUMN sid TEXT;

CREATE TABLE trusted_devices_next (
 hash TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), client_id TEXT NOT NULL, name TEXT NOT NULL,
 created INTEGER NOT NULL, last_used INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 PRIMARY KEY(hash, client_id)
);
INSERT INTO trusted_devices_next(hash, user_id, client_id, name, created, last_used, expires_at)
 SELECT hash, user_id, client_id, name, created, last_used, expires_at FROM trusted_devices;
DROP TABLE trusted_devices;
ALTER TABLE trusted_devices_next RENAME TO trusted_devices;
CREATE INDEX trusted_devices_user ON trusted_devices(user_id);
CREATE INDEX trusted_devices_expiry ON trusted_devices(expires_at);
