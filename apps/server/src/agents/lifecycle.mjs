// Explicit typestate transition tables and monotonic security invariants for Imprim's
// OAuth 2.1 / PKCE, RFC 8628 device authorization, delegated agent grant, refresh-token family,
// DPoP key-binding, and scope-attenuation lifecycles.
import { invariant } from '../lib/errors.mjs';

const freezeTable = table => Object.freeze(
    Object.fromEntries(Object.entries(table).map(([state, next]) => [state, Object.freeze([...next])]))
);

// 1. Authorization code lifecycle (OIDC & delegated agent codes, RFC 9700 §4.2.4).
export const AUTH_CODE_STATES = Object.freeze(['issued', 'consumed', 'expired', 'replayed']);
export const AUTH_CODE_TRANSITIONS = freezeTable({
    issued: ['consumed', 'expired'],
    consumed: ['replayed'],
    expired: [],
    replayed: []
});

// 2. RFC 8628 device authorization lifecycle (monotonic; terminal states never reopen).
export const DEVICE_STATES = Object.freeze(['pending', 'approved', 'denied', 'consumed', 'expired']);
export const DEVICE_TRANSITIONS = freezeTable({
    pending: ['approved', 'denied', 'expired'],
    approved: ['consumed', 'expired'],
    denied: [],
    consumed: [],
    expired: []
});

// 3. Delegated agent grant lifecycle (revoked and expired are strictly terminal).
export const GRANT_STATES = Object.freeze(['active', 'revoked', 'expired']);
export const GRANT_TRANSITIONS = freezeTable({
    active: ['active', 'revoked', 'expired'],
    revoked: [],
    expired: []
});

// 4. Refresh-token rotation family lifecycle (single-use grace window + reuse revocation).
export const REFRESH_TOKEN_STATES = Object.freeze(['live', 'spent_grace', 'spent_final', 'reused']);
export const REFRESH_TOKEN_TRANSITIONS = freezeTable({
    live: ['spent_grace', 'spent_final'],
    spent_grace: ['spent_final', 'reused'],
    spent_final: ['reused'],
    reused: []
});

// 5. DPoP key-binding monotonicity (once bound to a jkt, can never downgrade to Bearer or switch jkt).
export const DPOP_STATES = Object.freeze(['unbound', 'bound']);
export const DPOP_TRANSITIONS = freezeTable({
    unbound: ['unbound', 'bound'],
    bound: ['bound']
});

export function canTransition(table, from, to) {
    return Object.hasOwn(table, from) && table[from].includes(to);
}

export function assertTransition(table, from, to, code = 'invalid_grant', message = 'Invalid lifecycle transition.') {
    invariant(canTransition(table, from, to), code, message);
    return to;
}

export function assertAuthCodeTransition(from, to) {
    return assertTransition(AUTH_CODE_TRANSITIONS, from, to, 'invalid_grant', 'Invalid authorization code transition.');
}

export function deviceState(row, now = Date.now()) {
    if (!row) return 'expired';
    if (row.status === 'denied' || row.status === 'consumed') return row.status;
    if (row.expires_at <= now) return 'expired';
    if (row.status === 'pending' || row.status === 'approved') return row.status;
    return 'expired';
}

export function assertDeviceTransition(from, to) {
    return assertTransition(DEVICE_TRANSITIONS, from, to, 'invalid_grant', 'Invalid device authorization transition.');
}

export function effectiveGrantExpiry(grant, maxGrantDays) {
    const policyCap = grant.created + maxGrantDays * 86400000;
    return Math.min(grant.expires_at, policyCap);
}

export function grantState(grant, now = Date.now(), maxGrantDays = null) {
    if (!grant) return 'revoked';
    if (grant.revoked_at !== null && grant.revoked_at !== undefined) return 'revoked';
    const cap = maxGrantDays === null ? grant.expires_at : effectiveGrantExpiry(grant, maxGrantDays);
    if (cap <= now) return 'expired';
    return 'active';
}

export function assertGrantTransition(from, to) {
    return assertTransition(GRANT_TRANSITIONS, from, to, 'invalid_grant', 'Invalid agent grant transition.');
}

// Classify a presented refresh token row with respect to its grace window and successor liveness.
export function refreshTokenState(token, { now = Date.now(), graceMs = 10000, successorLive = false } = {}) {
    if (!token) return 'reused';
    if (token.spent_at === null || token.spent_at === undefined) return 'live';
    if (token.spent_at > now - graceMs && token.replacement_hash && token.grace_spent === 0 && successorLive) {
        return 'spent_grace';
    }
    return 'spent_final';
}

export function assertRefreshTransition(from, to) {
    return assertTransition(REFRESH_TOKEN_TRANSITIONS, from, to, 'invalid_grant', 'Invalid refresh token transition.');
}

// Enforce DPoP monotonicity: required policy rejects unbound; bound grants reject Bearer or a different jkt.
export function assertDpopTransition(policy, currentJkt, presentedJkt) {
    const from = currentJkt ? 'bound' : 'unbound';
    const to = presentedJkt ? 'bound' : 'unbound';
    invariant(policy !== 'required' || to === 'bound', 'invalid_dpop_proof', 'This app requires DPoP-bound tokens.', 400);
    invariant(canTransition(DPOP_TRANSITIONS, from, to), 'invalid_dpop_proof', 'This grant is bound to another DPoP key.', 400);
    invariant(!currentJkt || currentJkt === presentedJkt, 'invalid_dpop_proof', 'This grant is bound to another DPoP key.', 400);
    return presentedJkt ?? null;
}

// Parse a canonical space-delimited scope string (non-empty, distinct tokens, no extra whitespace).
export function parseScopeList(scope) {
    if (typeof scope !== 'string' || !scope.length) return null;
    const list = scope.split(' ');
    if (!list.length || list.some(s => !s) || new Set(list).size !== list.length) return null;
    return list;
}

// Strict scope attenuation: child scopes must be a non-empty duplicate-free subset of parent scopes
// (and, when supplied, also a subset of an active app scope catalogue).
export function assertAttenuatedScopes(parentScope, requestedScope, {
    catalogue = null,
    code = 'invalid_scope',
    message = 'Refresh can only narrow the granted scopes.'
} = {}) {
    const parent = Array.isArray(parentScope) ? parentScope : parseScopeList(parentScope);
    invariant(parent && parent.length > 0, code, message);
    const parentSet = new Set(parent);
    const asked = requestedScope === undefined ? parent : (Array.isArray(requestedScope) ? requestedScope : parseScopeList(requestedScope));
    invariant(
        asked && asked.length > 0 && new Set(asked).size === asked.length &&
        asked.every(s => parentSet.has(s) && (catalogue === null || Object.hasOwn(catalogue, s))),
        code,
        message
    );
    return asked.join(' ');
}
