import { scriptPath } from '../i18n/index.mjs';
import { personMessage } from './person-messages.mjs';

// These scripts only read structured presentation copy. Network errors, parsing errors and browser exceptions
// can all fail the action without supplying text to the page.
export function browserFeedback(locale) {
    const env = { I18N: { locale } };
    return `const serviceProblem=${JSON.stringify(personMessage(env, 'service'))};
const passkeyCancelled=${JSON.stringify(personMessage(env, 'passkey_cancelled'))};
const passkeyFailed=${JSON.stringify(personMessage(env, 'passkey_failed'))};
class PageProblem extends Error { constructor(problem){super();this.problem=problem;} }
async function pageJson(response){
 const body=await response.json();
 if(!response.ok)throw new PageProblem(body.problem||serviceProblem);
 return body;
}
function fieldError(input,text){
 const id=input.id+'-script-error';
 let note=document.getElementById(id);
 if(!note){
  note=document.createElement('p');note.id=id;note.className='fd-field-error';note.setAttribute('role','alert');
  input.parentElement.append(note);
 }
 const description=(input.getAttribute('aria-describedby')||'').split(' ').filter(value=>value!==id).join(' ');
 note.hidden=false;note.textContent=text;input.setAttribute('aria-invalid','true');
 input.setAttribute('aria-describedby',[description,id].filter(Boolean).join(' '));input.focus();
 input.addEventListener('input',()=>{
  note.hidden=true;input.removeAttribute('aria-invalid');
  if(description)input.setAttribute('aria-describedby',description);else input.removeAttribute('aria-describedby');
 },{once:true});
}
function tell(problem,{neutral=false,focus=true}={}){
 const box=document.getElementById('message-box');
 if(!box)return;
 box.hidden=!problem;
 if(!problem)return;
 box.dataset.tone=neutral?'info':'danger';
 box.setAttribute('role',neutral?'status':'alert');
 const title=document.getElementById('message-title');
 title.textContent=problem.title||'';title.hidden=!problem.title||['limited','limited_15'].includes(problem.reason);
 document.getElementById('message').textContent=problem.text;
 if(focus)box.focus();
}`;
}

// The markup and these scripts ship together. Refresh URLs when their DOM or response contract changes.
export function hostedScriptPath(env, path) {
    const localized = scriptPath(env, path);
    return localized + (localized.includes('?') ? '&' : '?') + 'v=2';
}
