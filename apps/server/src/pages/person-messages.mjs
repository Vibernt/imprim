// Reasons describe what a person can do. AppError.code and its diagnostic stay independent of this copy.
import { msg, t } from '../i18n/index.mjs';

export const personMessages = Object.freeze({
    service: [msg('Something went wrong'), msg('This is a problem on our side, not yours. Try again in a few minutes.'), msg('Try again')],
    human_required: ['', msg('Complete the check below, then try again.')],
    human_failed: ['', msg('That check didn’t go through. Try it again.')],
    limited: [msg('Too many attempts'), msg('Wait a few minutes, then try again.'), msg('Try again')],
    limited_15: [msg('Too many attempts'), msg('Wait fifteen minutes, then try again.'), msg('Try again')],
    email: ['', msg('Enter a full email address, like you@example.com.')],
    workspace_name: ['', msg('Use 120 characters or fewer.')],
    link_dead: [msg('This link no longer works'), msg('It has expired or was already used. Ask for a new one.'), msg('Get a new link')],
    console_link_dead: [msg('This link no longer works'), msg('It has expired, was already used, or was asked for in another browser. Ask for a new one here.'), msg('Email me a new link')],
    link_incomplete: [msg('This link is incomplete'), msg('Open it again from the email, or ask for a new one.'), msg('Get a new link')],
    expired: [msg('This sign-in has expired'), msg('Start again from {app}.'), msg('Sign in to {app}')],
    expired_no_app: [msg('This sign-in has expired'), msg('Choose an app to sign in.'), msg('Choose an app')],
    other_browser: [msg('Continue where you started'), msg('This sign-in was started in another browser. Go back to it, or start again here.'), msg('Sign in to {app}')],
    cookies: [msg('Reload and try again'), msg('Your browser didn’t keep this sign-in. Check that cookies are allowed, then try again.'), msg('Try again')],
    app_request: [msg('Can’t start sign-in'), msg('The link from the app isn’t set up correctly. Go back and try again, or contact the app’s support.'), msg('Choose an app')],
    provider_cancelled: ['', msg('You cancelled {provider} sign-in. Try again or choose another way.')],
    provider_expired: [msg('This sign-in has expired'), msg('Your {provider} sign-in took too long or was already used.'), msg('Try again')],
    provider_failed: [msg('That didn’t work'), msg('We couldn’t sign you in with {provider}. Try again, or choose another way.'), msg('Try again')],
    provider_unverified: [msg('Email not verified'), msg('{provider} hasn’t verified your address. Verify it there, or choose another way to sign in.'), msg('Choose another way')],
    method: [msg('Choose another way'), msg('{app} doesn’t accept this way of signing in.'), msg('Choose another way')],
    link_required: [msg('Sign in by email first'), msg('{email} already has an account. Use an email link this time, then you can use {provider}.'), msg('Email me a link')],
    not_invited: [msg('You’re not invited yet'), msg('{email} doesn’t have access to {app}. Use the address you were invited with, or ask the person who invited you.'), msg('Use another address')],
    no_account: [msg('No account yet'), msg('{email} doesn’t have an account here. Create one, or use another address.'), msg('Create an account')],
    admin_address: [msg('Use another address'), msg('{email} manages {realm}, so it can’t be used for apps.'), msg('Use another address')],
    account_unavailable: [msg('This account can’t sign in'), msg('Contact {support} for help.'), msg('Use another address')],
    console_unavailable: [msg('This account can’t sign in'), msg('Ask another administrator for help.'), msg('Use another address')],
    signup_closed: [msg('Sign-up is closed'), msg('{app} isn’t taking new accounts right now. If you already have one, sign in.'), msg('Sign in')],
    passkey_cancelled: ['', msg('No passkey was used. Try again or choose another way.')],
    passkey_failed: ['', msg('That passkey didn’t work. Try again or choose another way.')],
    device: ['', msg('That code isn’t valid. Check it, or get a new one from your agent.')],
    workspace: [msg('This choice is no longer available'), msg('Start again from {app}.'), msg('Sign in to {app}')],
    signed_out: [msg('You’re not signed in'), msg('Choose an app to sign in.'), msg('Choose an app')],
    missing: [msg('Page not found'), msg('This page may have moved. Choose an app to continue.'), msg('Choose an app')],
    gone: ['', msg('This was already removed. Reload the page.')],
    workspace_membership: [msg('No workspace access'), msg('You are not in any workspace that uses {app}.'), msg('Sign in to {app}')],
    choose_permissions: [msg('Choose permissions'), msg('Choose at least one permission.'), msg('Choose again')],
    permission_unavailable: [msg('Choose permissions'), msg('One of those permissions is unavailable. Choose again.'), msg('Choose again')],
    connection_unavailable: [msg('Connection unavailable'), msg('That connection can no longer be replaced.'), msg('Choose again')],
    connection_workspace: [msg('Choose a connection'), msg('That connection is for another workspace.'), msg('Choose again')],
    denied: [msg('That didn’t work'), msg('Go back and try again.'), msg('Try again')],
    access_changed: [msg('Access changed'), msg('Ask for a new email link and try again.'), msg('Get a new link')],
    password_missing: ['', msg('Enter your password, or choose to get an email link.')],
    password_wrong: ['', msg('The email or password is incorrect.')],
    password_length: [msg('Choose a password'), msg('Use 12 to 128 characters. A few unrelated words work well.'), msg('Try again')],
    password_email: [msg('Choose a password'), msg('Choose a password that’s different from your email address.'), msg('Try again')],
    password_repeat: [msg('Choose a password'), msg('Use a password with more different characters.'), msg('Try again')],
    password_breached: [msg('Choose a password'), msg('This password was found in a data breach. Choose a different one.'), msg('Try again')],
    password_current: [msg('Check your password'), msg('That isn’t your current password. Try again, or reset it from the sign-in page.'), msg('Try again')],
    password_proof: [msg('Sign in by email first'), msg('Use Forgot password? on the sign-in page to get a fresh link.'), msg('Sign in')],
    code_wrong: ['', msg('That code didn’t work. Enter the newest code from your app.')],
    recovery_wrong: ['', msg('That code didn’t work. Check it, or use another recovery code.')],
    mfa_recent: [msg('Confirm your second step'), msg('Use a code or a passkey to continue.'), msg('Continue')],
    security_fresh: [msg('Sign in again'), msg('Sign in again before changing your second step.'), msg('Sign in')],
    setup_expired: [msg('Setup expired'), msg('Start again to add your authenticator app.'), msg('Try again')],
    mfa_setup: [msg('Add a second step'), msg('Add an authenticator app or a passkey to continue.'), msg('Add a second step')]
});

export function personMessage(env, reason, vars) {
    const [title, text, action = ''] = personMessages[reason];
    return { title: title && t(env, title, vars), text: t(env, text, vars), action: action && t(env, action, vars) };
}

const reasonsByCode = {
    turnstile_required: 'human_required', turnstile_invalid: 'human_failed', rate_limit: 'limited',
    link_required: 'link_required', browser_binding: 'other_browser', origin: 'cookies', csrf: 'cookies',
    not_found: 'missing', login_required: 'signed_out', mfa_enrolment_required: 'mfa_setup',
    mfa_required: 'mfa_recent', reauth_required: 'security_fresh', weak_password: 'password_length', breached_password: 'password_breached'
};

export function refusalReason(env, error, path) {
    if (env.CONSOLE_SIGN_IN && error.reason === 'link_dead') return 'console_link_dead';
    if (env.CONSOLE_SIGN_IN && error.signInReason === 'account_unavailable') return 'console_unavailable';
    if (error.reason && !(env.PROVIDER_REQUEST && error.reason === 'email')) return error.reason;
    // A neutral refusal stays neutral, including unproved provider addresses.
    if (error.signInReason === 'admin_address') return 'admin_address';
    if (error.signInReason === 'not_invited') return 'not_invited';
    if (error.signInReason === 'account_unavailable') return 'account_unavailable';
    if (env.PROVIDER_REQUEST && error.status < 500 && error.reason === 'email') return 'provider_failed';
    if (env.PROVIDER_REQUEST && (error.status === 502 || error.code === 'invalid_grant')) return 'provider_failed';
    if (error.code === 'provider_unavailable') return 'provider_failed';
    if (error.status >= 500) return 'service';
    if (path === '/authorize' || path === '/logout' && ['invalid_request', 'invalid_client'].includes(error.code)) return 'app_request';
    if (error.code === 'not_found' && path.startsWith('/v1/account/')) return 'gone';
    if (Object.hasOwn(reasonsByCode, error.code)) return reasonsByCode[error.code];
    if (path.startsWith('/v1/auth/passkey/') || path.startsWith('/account/passkeys/') || path.startsWith('/v1/account/passkeys/')) return 'passkey_failed';
    if (env.SIGN_IN_ATTEMPT && ['github', 'google'].includes(env.SIGN_IN_ATTEMPT.method)) return 'provider_failed';
    return 'denied';
}
