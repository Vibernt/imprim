import { html, nothing, type TemplateResult } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { icon } from '../../../lib/icon';
import { card } from '../../page-layout';
import { assetUrl } from './logos';
import type { Branding } from './types';

const sections = [
  ['look', 'Look', 'palette'], ['logos', 'Logos', 'image'], ['name', 'Name and links', 'link'],
  ['languages', 'Languages', 'globe'], ['words', 'Words', 'type'],
] as const;
export type Section = typeof sections[number][0];

export function brandingTabs(selected: Section, panels: Record<Section, TemplateResult>,
  select: (section: Section) => void, pending: boolean) {
  return html`
    <div class="fd-tabs" role="tablist" aria-label="Branding"
      @fd:change=${(event: CustomEvent<{ value: Section }>) => select(event.detail.value)}>
      ${sections.map(([id, label, glyph]) => html`
        <button class="fd-tab" type="button" role="tab" aria-selected=${String(selected === id)}
          id=${'branding-tab-' + id} aria-controls=${'branding-panel-' + id} data-value=${id}>${icon(glyph)}${label}</button>`)}
    </div>
    ${sections.map(([id, label]) => html`
      <div class="fd-tab-panel" id=${'branding-panel-' + id} role="tabpanel" aria-labelledby=${'branding-tab-' + id}
        ?hidden=${selected !== id}>
        <fieldset class="fd-stack" data-gap="4" ?disabled=${pending}>
          <legend class="fd-sr-only">${label}</legend>
          ${card(label, panels[id])}
        </fieldset>
      </div>`)}
  `;
}

export function specimen(brand: Branding, realmName: string) {
  const name = brand.name || realmName;
  const design = JSON.stringify({ name, mark: brand.mark && assetUrl(brand.mark),
    logo: brand.logo_light && assetUrl(brand.logo_light), logoDark: brand.logo_dark && assetUrl(brand.logo_dark) });
  return card('Sign-in preview', html`
    <div class="fd-screen" inert aria-label="Sample sign-in">
      ${keyed(design, html`<div data-fd-brand=${design}>
        <div class="fd-brand"><span class="fd-brand-name">${name}</span></div>
      </div>`)}
      <div class="fd-corners"><article class="fd-card im-sign-in-card" data-size="lg" data-variant="sunken">
        <header class="fd-stack im-auth-copy" data-gap="2">
          <p class="fd-h1 im-auth-title">${brand.copy?.sign_in_heading || 'Sign in to ' + name}</p>
          ${brand.copy?.sign_in_help ? html`<p class="fd-muted">${brand.copy.sign_in_help}</p>` : nothing}
        </header>
        <div class="fd-stack" data-gap="3">
          <div class="fd-stack" data-gap="4">
            <div class="fd-field"><label class="fd-field-label" for="branding-preview-email">Email</label>
              <input class="fd-input" id="branding-preview-email" data-size="lg" type="email" placeholder="you@example.com"></div>
            <button class="fd-btn" data-variant="primary" data-size="lg" data-block type="button">
              ${icon('mail')}<span>Email me a link</span>
            </button>
          </div>
        </div>
      </article></div>
    </div>
    <div class="fd-row" data-wrap data-gap="3">
      <a class="fd-link" href="/admin/branding/preview" target="_blank" rel="noopener">Open saved sign-in page${icon('arrow-up-right')}</a>
      <a class="fd-link" href="/admin/branding/email-preview" target="_blank" rel="noopener">Open sample email${icon('arrow-up-right')}</a>
    </div>
  `);
}

export const leaveDialog = () => html`
  <dialog class="fd-dialog" id="branding-leave-dialog" data-size="sm" aria-labelledby="branding-leave-title">
    <div class="fd-dialog-head">
      <h2 class="fd-h3 fd-dialog-title" id="branding-leave-title">Discard unsaved branding?</h2>
      <p class="fd-dialog-desc">Changes you have not saved will be lost.</p>
    </div>
    <div class="fd-dialog-foot">
      <button class="fd-btn" type="button" data-variant="ghost" data-fd-dialog-close value="stay">Keep editing</button>
      <button class="fd-btn" type="button" data-variant="danger" data-fd-dialog-close value="leave">Discard and leave</button>
    </div>
  </dialog>`;
