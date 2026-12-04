import { ICONS } from 'fire-design/fire/js/icons.js';
import { scriptPath } from '../i18n/index.mjs';
import { personMessage } from './person-messages.mjs';

// These scripts only read structured presentation copy. Network errors, parsing errors and browser exceptions
// can all fail the action without supplying text to the page.
export function browserFeedback(locale) {
    const env = { I18N: { locale } };
    return `const serviceProblem=${JSON.stringify(personMessage(env, 'service'))};
const passkeyCancelled=${JSON.stringify(personMessage(env, 'passkey_cancelled'))};
const passkeyFailed=${JSON.stringify(personMessage(env, 'passkey_failed'))};
const alertIcon=${JSON.stringify(ICONS['circle-alert'])};
const infoIcon=${JSON.stringify(ICONS['info'])};
class PageProblem extends Error { constructor(problem){super();this.problem=problem;} }
async function pageJson(response){
 const body=await response.json();
 if(!response.ok)throw new PageProblem(body.problem||serviceProblem);
 return body;
}
function fieldError(input,text){
 const id=input.id+'-error';
 let note=document.getElementById(id);
 if(!note){
  note=document.createElement('p');note.id=id;note.className='fd-field-error';note.setAttribute('role','alert');
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','fd-icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('data-size','14');svg.setAttribute('aria-hidden','true');
  svg.innerHTML=alertIcon;
  const span=document.createElement('span');
  note.append(svg,span);
  (input.closest?.('.fd-field')||input.parentElement).append(note);
 }
 let span=note.querySelector?.('span');
 if(!span){span=document.createElement('span');note.append(span);}
 const description=(input.getAttribute('aria-describedby')||'').split(/\\s+/).filter(value=>value&&value!==id).join(' ');
 note.hidden=false;span.textContent=text;input.setAttribute('aria-invalid','true');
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
 const icon=box.querySelector?.('.fd-callout-icon');
 if(icon)icon.innerHTML=neutral?infoIcon:alertIcon;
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
