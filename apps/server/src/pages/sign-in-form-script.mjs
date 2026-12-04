import { msg, translate } from '../i18n/index.mjs';
import { personMessage } from './person-messages.mjs';

const sending = msg('Sending…');
export const formScript = locale => `
const resume=document.getElementById('request')?.dataset?.resumeHref;
if(resume)history.replaceState(null,'',resume);
const signupFields=document.getElementById('signup-fields');
const emailForm=document.getElementById('email-form');
const openSignup=document.getElementById('open-signup'), closeSignup=document.getElementById('close-signup');
function showSignup(active){
 const submit=document.getElementById('send-signup');
 const actions=document.getElementById('sign-in-actions');
 for(const node of emailForm.querySelectorAll('[data-sign-in-only]'))node.hidden=active;
 // Enter targets the first submit button, even if that button is hidden.
 for(const control of actions.querySelectorAll('button')){
  control.type=active?'button':'submit';
  control.disabled=active;
 }
 submit.type=active?'submit':'button';
 const providers=document.getElementById('signup-providers');
 if(providers){
  providers.hidden=!active;
  for(const control of providers.querySelectorAll('button')){
   control.type=active?'submit':'button';
   control.disabled=!active;
  }
 }
 for(const node of emailForm.parentElement.children)if(node!==emailForm)node.hidden=active||Boolean(node.hasAttribute?.('data-passkey-unavailable'));
 if(!active&&emailForm.parentElement?.children){
  const kids=[...emailForm.parentElement.children];
  for(let i=0;i<kids.length;i++){
   if(kids[i].getAttribute?.('role')!=='separator')continue;
   let before=false,after=false;
   for(let j=i-1;j>=0&&kids[j].getAttribute?.('role')!=='separator';j--)if(!kids[j].hidden){before=true;break;}
   for(let j=i+1;j<kids.length&&kids[j].getAttribute?.('role')!=='separator';j++)if(!kids[j].hidden){after=true;break;}
   if(!before||!after)kids[i].hidden=true;
  }
 }
 document.getElementById('sign-in-head').hidden=active;
 document.getElementById('signup-head').hidden=!active;
 const password=document.getElementById('password');
 if(password){password.disabled=active;document.getElementById('set-password').disabled=active;}
 signupFields.hidden=submit.hidden=!active;
 document.getElementById('open-signup-line').hidden=active;
 closeSignup.hidden=submit.disabled=!active;
 tell(null);
 document.getElementById('email').focus();
}
openSignup?.addEventListener('click',()=>showSignup(true));
closeSignup?.addEventListener('click',()=>showSignup(false));
const postedHeaders={'content-type':'application/json','x-imprim-page':'1','accept-language':document.documentElement?.lang||'en'};
const emailError=${JSON.stringify(personMessage({ I18N: { locale } }, 'email').text)};
const passwordMissing=${JSON.stringify(personMessage({ I18N: { locale } }, 'password_missing').text)};
const email=emailForm?.elements.namedItem('email');
email?.addEventListener('invalid',event=>{event.preventDefault();fieldError(email,emailError);});
async function submit(action,submitter){
 if(emailForm.getAttribute('aria-busy')==='true')return;
 const form=new FormData(emailForm);
 if(action==='password'&&!form.get('password'))return fieldError(emailForm.elements.namedItem('password'),passwordMissing);
 const buttons=[...emailForm.querySelectorAll('button')].filter(button=>!button.disabled);
 emailForm.setAttribute('aria-busy','true');buttons.forEach(button=>button.disabled=true);tell(null);
 const label=submitter?.querySelector('span')||submitter;
 const original=label?.textContent;
 if(submitter){
  if(action==='password')submitter.setAttribute('aria-busy','true');
  else label.textContent=${JSON.stringify(translate(locale,sending))};
 }
 const common={email:form.get('email'),request_id:form.get('request_id'),turnstile:form.get('cf-turnstile-response')};
 try{
  if(action==='password'){
   const response=await fetch('/v1/auth/password',{method:'POST',headers:postedHeaders,body:JSON.stringify({...common,password:form.get('password')})});
   if(await showSignInRefusal(response))return;
   location.assign((await pageJson(response)).redirect);return;
  }
  const payload={...common,browser_page:true,purpose:action==='set'?'password':'sign_in'};
  if(action==='signup'){payload.purpose='signup';payload.workspace_name=form.get('workspace_name');}
  await pageJson(await fetch('/v1/auth/magic/request',{method:'POST',headers:postedHeaders,body:JSON.stringify(payload)}));
  location.assign(common.request_id?'/check-email?request_id='+encodeURIComponent(common.request_id):'/admin/check-email');
 }catch(error){
  const problem=error instanceof PageProblem?error.problem:serviceProblem;
  const invalid={email:'email',workspace_name:'workspace_name',password_wrong:'password'}[problem.reason];
  if(invalid)fieldError(emailForm.elements.namedItem(invalid),problem.text);
  else{
   if(problem.reason==='signup_closed'){
    if(signupFields&&!signupFields.hidden)showSignup(false);
    document.getElementById('signup-foot')?.remove();
   }
   tell(problem);
  }
  emailForm.removeAttribute('aria-busy');
  buttons.forEach(button=>button.disabled=button.hidden||Boolean(button.closest('[hidden]')));
  submitter?.removeAttribute('aria-busy');if(label)label.textContent=original;
  window.turnstile?.reset();
 }
}
document.getElementById('set-password')?.addEventListener('click',event=>{
 if(emailForm.reportValidity())submit('set',event.currentTarget);
});
emailForm?.addEventListener('submit',event=>{
 if(event.submitter?.hasAttribute('data-signup-provider'))return;
 event.preventDefault();
 const action=signupFields?.hidden===false?'signup':event.submitter?.value||'link';
 submit(action,event.submitter);
});`;

