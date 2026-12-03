// The address is for display only. Keep it out of URLs, and only on this browser for a short time.
import { cookie, cookies } from './session.mjs';

const name = '__Host-vi_check_email';
export function checkEmailCookie(id, email, purpose = 'sign_in') {
    return cookie(name, new URLSearchParams({ id, email, purpose }).toString(), 120);
}
export function checkEmailState(request, id) {
    const state = new URLSearchParams(cookies(request)[name]);
    const email = state.get('email');
    const purpose = state.get('purpose');
    return { email: state.get('id') === id && email && email.length <= 254 ? email : null,
        purpose: state.get('id') === id && ['signup', 'password'].includes(purpose) ? purpose : 'sign_in' };
}
