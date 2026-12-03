import { fill } from '../i18n/languages.mjs';
// The English diagnostic and its values stay available to protocol callers. A stable reason selects customer copy
// when several situations share a machine-facing code.
export class AppError extends Error {
    constructor(status, code, message, vars, reason) {
        super(fill(message, vars));
        this.status = status;
        this.code = code;
        this.msgid = message;
        this.vars = vars;
        this.reason = reason;
    }
}
export function invariant(condition, code, message, status = 400, vars, reason) {
    if (!condition) throw new AppError(status, code, message, vars, reason);
}
// A back-channel endpoint answered but did not accept the event; the status is kept for the delivery report.
export function assertDelivered(response, message) {
    if (response.ok && !response.redirected) return;
    throw Object.assign(new AppError(400, 'backchannel_failed', message), { httpStatus: response.status });
}
