// Native HTML form submission on POST /login (when JavaScript is disabled or unavailable).
// Reuses the exact same Origin, browser-binding, Turnstile, rate-limit and authentication checks.
import { AppError } from '../lib/errors.mjs';
import { acceptsHtml, readBody } from '../lib/http.mjs';
import { assertOrigin } from './session.mjs';
import { requestMagic } from './magic.mjs';
import { passwordSignIn } from './password.mjs';

export async function loginPost(request, env, ctx) {
    if (!acceptsHtml(request)) throw new AppError(404, 'not_found', 'Endpoint not found.');
    assertOrigin(request, env);
    const input = await readBody(request, 'form');
    env.LOGIN_FORM = {
        signup: input.action === 'signup',
        email: typeof input.email === 'string' && input.email.length <= 254 ? input.email : ''
    };
    const isPassword = input.action === 'password' ||
        (!input.action && typeof input.password === 'string' && input.password.length > 0);
    if (isPassword) {
        env.SIGN_IN_ATTEMPT = { method: 'password', emailRequest: false };
        return passwordSignIn(request, env, { loginForm: true, input });
    }
    const purpose = input.action === 'signup' ? 'signup' : 'sign_in';
    return requestMagic(request, env, ctx, { loginForm: true, input: { ...input, purpose } });
}
