import { hostedScriptPath } from './browser-feedback.mjs';
import { appName } from '../branding/app-identity.mjs';
import { appStartUrl } from '../oidc/app-start.mjs';
import { msg, t, useLocale, translate } from '../i18n/index.mjs';
import { page } from './layout.mjs';
import { button, escapeHtml, heading, linkButton } from './ui.mjs';
import { personMessage } from './person-messages.mjs';

export const emailLinkScriptPath = '/assets/sign-in-any-browser.js';
const purposes = {
    sign_in: [msg('Sign in'), msg('You’re signing in to {app} as {email}.'), msg('Sign in')],
    signup: [msg('Create an account'), msg('You’re creating an account for {app} as {email}.'), msg('Create account')],
    password: [msg('Set your password'), msg('You’re setting a password for {app} as {email}.'), msg('Continue')]
};
const adminSignInDescription = msg('You’re signing in to the {app} admin console as {email}.');

export function emailLinkConfirmation(env, retryHref = '/login') {
    return `<section id="confirm" class="fd-stack" data-gap="6" data-retry-href="${escapeHtml(retryHref)}" hidden>
<header class="fd-stack im-auth-copy" data-gap="2" aria-live="polite"><h1 class="fd-h1 im-auth-title" id="confirm-title">${escapeHtml(t(env, 'Checking your link…'))}</h1>
<p class="fd-muted" id="confirm-identity" hidden></p>
<p class="fd-muted" id="confirm-browser" hidden>${escapeHtml(t(env, 'This browser will be signed in.'))}</p></header>
${button(t(env, 'Sign in'), { id: 'verify', type: 'button', variant: 'primary', size: 'lg', block: true, disabled: true })}
<a class="fd-btn" data-variant="primary" data-size="lg" data-block id="confirm-retry" href="${escapeHtml(retryHref)}" hidden><span></span></a></section>`;
}

export async function foreignEmailLinkPage(env, { client, uiLocales }, cookies) {
    useLocale(env, { client, uiLocales });
    const start = appStartUrl(env, client), href = start?.href || '/login';
    const { title, text, action } = personMessage(env, 'other_browser', { app: await appName(env, client) });
    const retry = linkButton(start ? action : t(env, 'Choose an app'), href, { variant: 'primary', size: 'lg', block: true });
    return page(title, `<section id="request" class="fd-stack" data-gap="4">${heading(title, text)}${retry}</section>
${emailLinkConfirmation(env, href)}`, { client, cookies, script: hostedScriptPath(env, emailLinkScriptPath) });
}

export function confirmationScript(locale, console = false) {
    const labels = Object.fromEntries(Object.entries(purposes).map(([key, ids]) => [key, ids.map(id => translate(locale, id))]));
    if (console) labels.sign_in[1] = translate(locale, adminSignInDescription);
    const env = { I18N: { locale } };
    return `
const params=new URLSearchParams(location.hash.slice(1));
if(params.has('token')){
 const token=params.get('token');
 history.replaceState(null,'',location.pathname+location.search);
 const form=document.getElementById('request'), confirm=document.getElementById('confirm');
 for(const id of ['sign-in-head','signup-head','signup-foot','message-box']){
  const panel=document.getElementById(id);if(panel)panel.hidden=true;
 }
 form.hidden=true;confirm.hidden=false;
 const button=document.getElementById('verify'), retry=document.getElementById('confirm-retry');
 const title=document.getElementById('confirm-title'), identity=document.getElementById('confirm-identity');
 const browserNote=document.getElementById('confirm-browser');
 const post=(action,fields)=>fetch('/v1/auth/magic/'+action,{method:'POST',headers:{'content-type':'application/json','x-imprim-page':'1','accept-language':document.documentElement?.lang||'en'},
  body:JSON.stringify({token,admin_console:${console},...fields})});
 function fail({title: heading,text,action,href}){
  title.textContent=heading||serviceProblem.title;
  identity.textContent=text;
  identity.hidden=false;browserNote.hidden=true;button.hidden=true;
  retry.href=href&&href!=='/login'?href:confirm.dataset.retryHref;
  retry.firstElementChild.textContent=action||serviceProblem.action;retry.hidden=false;retry.focus();
 }
 const failed=error=>fail(error instanceof PageProblem?error.problem:serviceProblem);
 (async()=>{
  if(!token)return fail(${JSON.stringify(personMessage(env,'link_incomplete'))});
  const result=await pageJson(await post('inspect',{}));
  const [heading,description,label]=${JSON.stringify(labels)}[result.purpose];
  title.textContent=heading;
  identity.textContent=description.replace(/\\{(app|email)\\}/g,(_,key)=>result[key]);
  identity.hidden=false;browserNote.hidden=!result.other_browser;
  button.firstElementChild.textContent=label;
  button.addEventListener('click',async()=>{
   button.disabled=true;
   try{
    const next=${console ? "new URLSearchParams(location.search).get('next')||undefined" : 'undefined'};
    const response=await post('verify',{browser_response:true,inspected:true,...(next?{next}:{})});
    if(await showSignInRefusal(response))return;
    const {redirect}=await pageJson(response);
    ${console ? "const target=new URL(redirect,location.origin);location.assign(target.origin===location.origin&&(target.pathname==='/admin'||target.pathname.startsWith('/admin/'))?target.pathname+target.search:'/admin');" : 'location.assign(redirect);'}
   }catch(error){failed(error);}
  });
  button.disabled=false;button.focus();
 })().catch(failed);
}`;
}
