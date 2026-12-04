import { AppError } from '../lib/errors.mjs';
import { acceptsHtml, json, readBody, tokenShape } from '../lib/http.mjs';
import { consoleDestination, safeAdminNext } from './console-layout.mjs';
import { consoleError, consoleLogin } from './console-sign-in.mjs';
import { browserProblem, retryFor, servicePage } from './refusal-page.mjs';
import { personMessage, refusalReason } from './person-messages.mjs';
import { signInPage } from './sign-in.mjs';
import { signInAgainHref } from './next-steps.mjs';
import { signedOutPage, withBrand } from './layout.mjs';
import { signInError } from './status.mjs';
import { pendingRequest } from '../oidc/requests.mjs';
import { workspaceApiPath } from '../workspaces/api.mjs';
import { catalogues, t, tError, useConsoleLocale } from '../i18n/index.mjs';
import { liveSignupEnabled } from '../auth/signup-policy.mjs';
import { reportSignInError } from '../auth/sign-in-refusals.mjs';
import { cookie } from '../auth/session.mjs';
import { OAUTH_COOKIE } from '../auth/github-sign-in.mjs';
import { GOOGLE_COOKIE } from '../auth/google-sign-in.mjs';
import { UPSTREAM_COOKIE } from '../providers/upstream.mjs';

const PROVIDER_CALLBACK = /^\/login\/provider\/[a-z][a-z0-9-]{1,39}\/callback$/;
// Browser endpoints whose errors a person reads (sign-in.js, passkey.js and the account forms show them).
const PEOPLE_PATHS = /^\/(?:v1\/(?:me$|auth\/|account\/)|account(?:\/|$)|mfa$|agent\/consent$|machine-client$|workspace-join$|workspace-access$|switch-account$|device$|logout$|login$|admin\/login$|signed-in$)/;
// Browser form posts whose refusals are pages. Scripts on these paths do not ask for HTML.
export const HTML_FORMS = new Set(['/admin/login', '/login', '/logout', '/account/mfa', '/account/passkeys/remove',
    '/account/email/confirm', '/authorize', '/workspace-join', '/workspace-access', '/switch-account', '/agent/consent', '/machine-client', '/mfa', '/account/password',
    '/v1/auth/google/signup', '/v1/auth/github/signup']);
// Resolve a retry through the same browser and app checks as the original request.
export async function lookUpSignIn(env, request, url, form) {
    try {
        const values = form ? await readBody(form, 'form') : null;
        if (values && ['/mfa', '/account/mfa'].includes(url.pathname) && consoleDestination(values)) {
            env.CONSOLE_SIGN_IN = true;
            useConsoleLocale(env);
        }
        if (url.pathname === '/admin/login') {
            const next = request.method === 'GET' ? url.searchParams.get('next') : values?.next;
            if (typeof next === 'string' && next) env.CONSOLE_NEXT = safeAdminNext(next);
        }
        if (url.pathname === '/login' && values && !env.LOGIN_FORM) {
            env.LOGIN_FORM = {
                signup: values.action === 'signup',
                email: typeof values.email === 'string' && values.email.length <= 254 ? values.email : ''
            };
        }
        const id = request.method === 'GET' ? url.searchParams.get('request_id') : values?.request_id;
        if (typeof id === 'string' && id) await pendingRequest(env, request, id);
    } catch (error) {
        if (!(error instanceof AppError) || error.status >= 500) throw error;
        if (error.reason === 'other_browser') env.SIGN_IN_REQUEST_REFUSAL = error;
    }
}
function logPageRefusal(error, reason) {
    const diagnostic = Object.hasOwn(catalogues.get('de'), error.msgid) ? error.msgid : undefined;
    console.info(JSON.stringify({ type: 'page_refusal', code: error.code, reason, diagnostic }));
}

export async function respondToRefusal(request, env, url, error, form) {
    try {
        await reportSignInError(env, error);
    } catch {
        console.error(JSON.stringify({ type: 'sign_in_refusal_audit_failed', code: 'internal_error' }));
    }
    const known = error instanceof AppError;
    if (!known) console.error(JSON.stringify({ type: 'request_failed', code: 'internal_error' }));
    const code = known ? error.code : 'server_error', status = known ? error.status : 500;
    // A person's browser may POST an authorization request (OIDC Core 3.1.2.1); refusals before the redirect is trusted are pages.
    const workspaceRequest = workspaceApiPath(request.method, url.pathname);
    const jsonRequest = workspaceRequest || (request.method === 'GET' && url.pathname === '/v1/users') ||
        /^\/(?:v1\/(?:me$|account\/|i18n\/)|admin\/api(?:\/|$))/.test(url.pathname);
    // Forms people submit on Imprim's pages answer a page too: a JSON body in the browser is a dead end.
    const html = !jsonRequest && (request.method === 'GET' || HTML_FORMS.has(url.pathname)) &&
        acceptsHtml(request);
    // A person who opens their account page while signed out gets a page that says how to sign in, whatever
    // the request's Accept header; API clients of the same paths use POST and still get JSON.
    const signedOut = code === 'login_required' && request.method === 'GET' && /^\/(account(\/|$)|mfa$)/.test(url.pathname);
    const requestStep = ['/mfa', '/account/mfa', '/account/password'].includes(url.pathname);
    const path = url.pathname;
    const security = /^\/v1\/account\/(?:security|password|mfa\/|passkeys\/)/.test(path);
    const display = (!jsonRequest && PEOPLE_PATHS.test(path) || security) && request.headers.get('x-imprim-page') === '1';
    const refusal = known ? error : new AppError(500, code, 'The request could not be completed.');
    let consoleSurface = path === '/admin/login' || env.CONSOLE_SIGN_IN;
    if (consoleSurface) env = { ...env, CONSOLE_SIGN_IN: true };
    let retryHref = retryFor(env);
    let response;
    try {
        // A retry URL is only navigation. Its request must still pass pendingRequest before it can be used.
        if (status >= 500 && !env.SIGN_IN?.id && !consoleSurface && (html || display)) {
            const id = url.searchParams.get('request_id') || (form && (await readBody(form, 'form').catch(() => null))?.request_id);
            if (tokenShape(id)) retryHref = signInAgainHref(id);
        }
        const reason = refusalReason(env, refusal, path);
        if (html || display) logPageRefusal(refusal, reason);
        if (html && env.PROVIDER_REQUEST && !env.SIGN_IN) {
            const { id, signup } = env.PROVIDER_REQUEST;
            let pending;
            try { pending = await pendingRequest(env, request, id); }
            catch (failure) { if (!(failure instanceof AppError) || failure.status >= 500) throw failure; }
            if (pending && reason === 'provider_cancelled') {
                const liveSignup = await liveSignupEnabled(env, pending.client);
                const notice = (await browserProblem(env, refusal, path, retryFor(env))).text;
                response = await signInPage(env, id, [], pending.client, { signup: !pending.row.agent_client_id && liveSignup,
                    signupView: signup, notice, status });
            }
        }
        if (!response && (signedOut ? requestStep : html) && env.REALM && status < 500 && !env.SIGN_IN)
            await lookUpSignIn(env, request, url, form);
        consoleSurface ||= Boolean(env.CONSOLE_SIGN_IN);
        if (status < 500) retryHref = env.RETRY?.href || retryFor(env);
        if (path === '/account/password' && reason.startsWith('password_') && reason !== 'password_proof')
            retryHref = env.SIGN_IN?.id ? `/account/password?request_id=${encodeURIComponent(env.SIGN_IN.id)}` : '/account/password';
        const inlineLoginReasons = new Set(['email', 'password_missing', 'password_wrong', 'workspace_name', 'human_required', 'human_failed', 'limited', 'limited_15']);
        if (!response && html && path === '/login' && status < 500 && inlineLoginReasons.has(reason) && env.SIGN_IN?.client && env.SIGN_IN?.id) {
            const liveSignup = await liveSignupEnabled(env, env.SIGN_IN.client);
            const signup = !env.SIGN_IN.agent && liveSignup;
            const signupView = signup && Boolean(env.LOGIN_FORM?.signup || reason === 'workspace_name');
            const copy = personMessage(env, reason);
            const emailError = reason === 'email' ? copy.text : undefined;
            const passwordError = reason === 'password_missing' || reason === 'password_wrong' ? copy.text : undefined;
            const fieldError = reason === 'workspace_name' ? copy.text : undefined;
            const errorBanner = emailError || passwordError || fieldError ? null : {
                title: ['limited', 'limited_15'].includes(reason) ? '' : copy.title,
                text: copy.text
            };
            response = await signInPage(env, env.SIGN_IN.id, [], env.SIGN_IN.client, {
                signup, signupView, status, fieldError, emailError, passwordError,
                emailValue: env.LOGIN_FORM?.email, errorBanner
            });
        }
        if (!response && html && reason === 'workspace_name' && env.SIGN_IN?.client && env.SIGN_IN?.id && path.endsWith('/signup')) {
            response = await signInPage(env, env.SIGN_IN.id, [], env.SIGN_IN.client,
                { signup: true, signupView: true, fieldError: personMessage(env, reason).text, status });
        }
        if (!response && html && consoleSurface && env.REALM) {
            const copy = personMessage(env, reason === 'link_dead' ? 'console_link_dead' : reason === 'provider_cancelled' ? 'denied' : reason);
            response = path === '/admin/login' && status < 500
                ? consoleLogin(request, env, { message: copy, reason, status, next: env.CONSOLE_NEXT })
                : consoleError(env, copy, status, env.CONSOLE_NEXT);
        }
        if (!response && signedOut) response = await signedOutPage(env, { forRequest: requestStep });
        if (!response && html) {
            const expired = request.method === 'GET' && reason === 'expired';
            const shown = reason === 'provider_cancelled' ? new AppError(status, code, refusal.msgid, undefined, 'provider_expired')
                : reason === 'signed_out' && env.SIGN_IN_REQUEST_REFUSAL
                    ? new AppError(status, code, refusal.msgid, undefined, 'other_browser') : refusal;
            response = env.REALM && reason !== 'service' ? await signInError(request, env, shown, path, { retryHref, expired })
                : await servicePage(env, status, retryHref);
        }
        if (!response && display) {
            const problem = await browserProblem(env, refusal, path, retryHref);
            response = json({ error: code, error_description: problem.text, problem }, status);
        }
        if (!response) {
            const people = PEOPLE_PATHS.test(path);
            const message = known ? (people ? tError(env, error) : error.message)
                : (people ? t(env, 'The request could not be completed.') : 'The request could not be completed.');
            response = json({ error: code, error_description: message }, status);
        }
        if (html || signedOut) response = await withBrand(response, env);
    } catch {
        console.error(JSON.stringify({ type: 'error_page_failed', code: 'internal_error' }));
        if (html || signedOut) return servicePage(env, 500, retryHref);
        if (display) {
            const problem = { ...personMessage(env, 'service'), reason: 'service', href: retryHref };
            return json({ error: code, error_description: problem.text, problem }, status);
        }
        const fallback = PEOPLE_PATHS.test(path) ? t(env, 'The request could not be completed.') : 'The request could not be completed.';
        return json({ error: code, error_description: fallback }, status);
    }
    if (code === 'invalid_client' && status === 401) response.headers.set('www-authenticate', `Basic realm="${(env.REALM?.display_name || 'identity').replace(/[^\x20-\x7e]|["\\]/g, '')}"`);
    if (code === 'invalid_token') response.headers.set('www-authenticate', 'Bearer error="invalid_token"');
    if (url.pathname === '/auth/github/callback') response.headers.append('set-cookie', cookie(OAUTH_COOKIE, '', 0));
    if (url.pathname === '/login/google/callback') response.headers.append('set-cookie', cookie(GOOGLE_COOKIE, '', 0));
    if (PROVIDER_CALLBACK.test(url.pathname)) response.headers.append('set-cookie', `${UPSTREAM_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0`);
    return response;
}
