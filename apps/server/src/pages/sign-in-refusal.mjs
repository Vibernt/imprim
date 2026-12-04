import { realmName } from '../branding/app-identity.mjs';
import { brandingFor } from '../branding/tokens.mjs';
import { t } from '../i18n/index.mjs';
import { page } from './layout.mjs';
import { signInAgainHref } from './next-steps.mjs';
import { personMessage } from './person-messages.mjs';
import { heading, linkButton } from './ui.mjs';

export const inviteOnlyText = env => t(env, 'Use the address you were invited with, or ask the person who invited you.');

function refusalPage(env, { client, row }, reason, vars, cookies) {
    const { title, text, action } = personMessage(env, reason, vars);
    return page(title, heading(title, text) +
        linkButton(action, signInAgainHref(row.id), { variant: 'primary', size: 'lg', block: true }),
    { client, cookies });
}

export function platformAddressPage(env, pending, email, cookies = []) {
    return refusalPage(env, pending, 'admin_address', { realm: realmName(env), email }, cookies);
}

export async function notInvitedPage(env, pending, email, cookies) {
    const app = (await brandingFor(env, pending.client)).name;
    return refusalPage(env, pending, 'not_invited', { email, app }, cookies);
}

// The browser has already POSTed the proof. Show its same-origin HTML response in place, without
// copying scripts or putting a refusal flag, email or credential into the URL or a cookie.
export const showSignInRefusal = `async function showSignInRefusal(response) {
 if(!response.ok||!response.headers.get('content-type')?.startsWith('text/html'))return false;
 const page=new DOMParser().parseFromString(await response.text(),'text/html');
 const content=page.querySelector('main');
 document.querySelector('main').replaceWith(content);
 document.title=page.title;
 document.documentElement.lang=page.documentElement.lang;
 const h=content.querySelector('h1');
 if(h){h.tabIndex=-1;h.focus();}else content.querySelector('a.fd-btn')?.focus();
 return true;
}`;
