-- Add workspace back-channel events and scope DPoP replay keys by key thumbprint.
CREATE TABLE events_v2(
    jti TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('logout','revocation','user','workspace')),
    sub TEXT,
    grant_id TEXT,
    resource TEXT,
    detail TEXT,
    received_at INTEGER NOT NULL
);
INSERT INTO events_v2(jti,kind,sub,grant_id,resource,detail,received_at)
    SELECT jti,kind,sub,grant_id,resource,detail,received_at FROM events;
DROP TABLE events;
ALTER TABLE events_v2 RENAME TO events;
CREATE INDEX events_grant ON events(grant_id) WHERE grant_id IS NOT NULL;

CREATE TABLE dpop_seen_v2(
    jkt TEXT NOT NULL,
    jti TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(jkt, jti)
);
INSERT INTO dpop_seen_v2(jkt,jti,expires_at)
    SELECT '',jti,expires_at FROM dpop_seen;
DROP TABLE dpop_seen;
ALTER TABLE dpop_seen_v2 RENAME TO dpop_seen;
CREATE INDEX dpop_seen_expiry ON dpop_seen(expires_at);
