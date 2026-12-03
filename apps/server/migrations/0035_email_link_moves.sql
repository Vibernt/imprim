-- A browser move permanently disqualifies this request from issuing an authorization code.
ALTER TABLE auth_requests ADD COLUMN email_link_move_id TEXT;
CREATE INDEX oauth_states_request ON oauth_states(request_id);
