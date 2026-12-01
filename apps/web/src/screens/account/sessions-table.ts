import { html, nothing, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { t } from '../../lib/i18n';
import { confirmRowId } from '../confirm-row';
import { rowMenu } from '../row-menu';
import { empty, when } from './access-view';

export interface Session {
  sid: string;
  method: string;
  auth_time: number;
  last_seen: number | null;
  expires_at: number;
  device: string;
  location: string | null;
  current: boolean;
}

interface TableOptions {
  titleId: string;
  signedOut: ReadonlySet<string>;
  bulkHeld: boolean;
  pending: boolean;
  question: (session: Session, id: string) => TemplateResult;
}

const method = (name: string) => ({ email: t('an email link'), password: t('a password'), passkey: t('a passkey'), github: 'GitHub', google: 'Google' })[name] ?? name;

// The Signed-in sessions card follows Fire's Devices and sessions screen (templates/sessions.html).
export function sessionsTable(sessions: Session[], options: TableOptions) {
  if (!sessions.length) return empty(t('No sessions yet'));
  return html`<div class="fd-table-wrap"><div class="fd-table-scroll">
    <table class="fd-table" data-stack aria-labelledby=${options.titleId}>
      <thead><tr>
        <th scope="col" data-col="fill">${t('Device')}</th>
        <th scope="col" data-col="md">${t('Where')}</th>
        <th scope="col" data-col="sm">${t('Last active')}</th>
        <th scope="col" data-col="sm">${t('Ends')}</th>
        <th scope="col" data-actions><span class="fd-sr-only">${t('Actions')}</span></th>
      </tr></thead>
      <tbody>${repeat(sessions, session => session.sid, session => sessionRow(session, options))}</tbody>
    </table>
  </div></div>`;
}

function sessionRow(session: Session, { signedOut, bulkHeld, pending, question }: TableOptions) {
  const id = `session-${session.sid}`;
  const ended = signedOut.has(session.sid);
  const actionable = !session.current && !ended;
  return html`<tr aria-busy=${actionable && bulkHeld ? 'true' : nothing}>
    <td data-stack-title><div class="fd-table-cell">
      <div class="fd-table-two"><span class="fd-table-title">${session.device}</span>
        <span class="fd-table-sub">${t('Signed in with {method}', { method: method(session.method) })}</span></div>
      ${session.current ? html`<span class="fd-status" data-tone="success">${t('This browser')}</span>` : nothing}
      ${ended ? html`<span class="fd-status" data-tone="neutral">${t('Signed out')}</span>` : nothing}
    </div></td>
    <td data-muted>${session.location ?? '—'}</td>
    <td data-muted>${when(session.last_seen)}</td>
    <td data-muted>${ended ? '—' : html`<time datetime=${new Date(session.expires_at).toISOString()}>${when(session.expires_at)}</time>`}</td>
    <td data-actions>${actionable ? rowMenu(id, t('More actions for {name}', { name: session.device }),
      [{ label: t('Sign out'), danger: true, confirmRow: confirmRowId(id) }], bulkHeld || pending) : nothing}</td>
  </tr>${actionable ? html`<tr class="fd-table-detail" hidden><td colspan="5">${question(session, id)}</td></tr>` : nothing}`;
}
