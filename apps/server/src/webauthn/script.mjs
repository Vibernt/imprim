// Browser side of the passkey ceremonies (served as /assets/passkey.js; CSP script-src 'self'). Its messages are
// translated per language (/assets/passkey.js?lang=de; i18n localizeScript).
import { browserFeedback } from '../pages/browser-feedback.mjs';
import { showSignInRefusal } from '../pages/sign-in-refusal.mjs';
export const passkeyScriptFor = locale => `(()=>{
${showSignInRefusal}
${browserFeedback(locale)}
const b64=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb64=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const csrf=()=>(document.cookie.match(/(?:^|; )__Host-vi_csrf=([^;]+)/)||[])[1]||'';
async function post(url,body){
 const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrf(),'x-imprim-page':'1','accept-language':document.documentElement?.lang||'en'},body:JSON.stringify(body)});
 if(url==='/v1/auth/passkey/verify'&&body.purpose==='login'&&await showSignInRefusal(r))return null;
 return pageJson(r);
}
async function assertWith(extra){
 const o=(await post('/v1/auth/passkey/options',extra)).publicKey;
 const c=await navigator.credentials.get({publicKey:{...o,challenge:unb64(o.challenge),allowCredentials:o.allowCredentials.map(x=>({...x,id:unb64(x.id)}))}});
 const r=c.response;
 return post('/v1/auth/passkey/verify',{...extra,id:c.id,clientDataJSON:b64(r.clientDataJSON),authenticatorData:b64(r.authenticatorData),signature:b64(r.signature),userHandle:r.userHandle&&r.userHandle.byteLength?b64(r.userHandle):undefined});
}
function hideOrphanedDividers(parent){
 if(!parent?.children)return;
 const kids=[...parent.children];
 for(let i=0;i<kids.length;i++){
  if(kids[i].getAttribute?.('role')!=='separator')continue;
  let before=false,after=false;
  for(let j=i-1;j>=0&&kids[j].getAttribute?.('role')!=='separator';j--)if(!kids[j].hidden){before=true;break;}
  for(let j=i+1;j<kids.length&&kids[j].getAttribute?.('role')!=='separator';j++)if(!kids[j].hidden){after=true;break;}
  if(!before||!after)kids[i].hidden=true;
 }
}
function wire(id,run){const b=document.getElementById(id);if(!b)return;if(!window.PublicKeyCredential){b.hidden=true;b.setAttribute?.('data-passkey-unavailable','1');hideOrphanedDividers(b.parentElement);return;}
 b.addEventListener('click',async e=>{e.preventDefault();b.disabled=true;try{await run(b);}catch(error){
  const cancelled=['NotAllowedError','AbortError'].includes(error.name);
  tell(cancelled?passkeyCancelled:error instanceof PageProblem?error.problem:passkeyFailed,{neutral:cancelled});
  b.disabled=false;
 }});}
wire('passkey-sign-in',async b=>{const result=await assertWith({purpose:'login',request_id:b.dataset.requestId});if(result)location.assign(result.redirect);});
wire('passkey-mfa',async b=>{location.assign((await assertWith({purpose:'mfa',request_id:b.dataset.requestId||undefined,next:b.dataset.next||undefined})).redirect);});
wire('passkey-add',async b=>{
 const o=(await post('/account/passkeys/options',{})).publicKey;
 const c=await navigator.credentials.create({publicKey:{...o,challenge:unb64(o.challenge),user:{...o.user,id:unb64(o.user.id)},excludeCredentials:o.excludeCredentials.map(x=>({...x,id:unb64(x.id)}))}});
 const added=await post('/account/passkeys/register',{clientDataJSON:b64(c.response.clientDataJSON),attestationObject:b64(c.response.attestationObject)});
 b.hidden=true;tell(null);
 const main=document.getElementById('enrollment-main');if(main)main.hidden=true;
 const form=document.getElementById('passkey-rename');
 const rename=()=>{form.elements.namedItem('id').value=added.id;const name=form.elements.namedItem('name');name.value=added.name;form.hidden=false;name.focus();name.select();};
 if(!added.recovery_codes.length)return rename();
 // A first passkey brings recovery codes, shown once: they stay on screen until the person says they saved them.
 const saved=document.getElementById('passkey-saved'),list=saved.querySelector('.fd-codes-list');
 list.replaceChildren(...added.recovery_codes.map(value=>{const item=document.createElement('li'),code=document.createElement('code');item.className='fd-codes-item';code.textContent=value;item.append(code);return item;}));
 saved.hidden=false;saved.focus();
 document.getElementById('passkey-codes-saved').addEventListener('click',()=>{list.replaceChildren();saved.hidden=true;rename();},{once:true});
});
})();`;

export const passkeyScript = passkeyScriptFor('en');
