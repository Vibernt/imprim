// Fire components rendered on the server, so pages that handle credentials need no client-side framework. Markup follows
// the Fire docs (docs/fire/VOCABULARY.md); copy follows docs/fire/WRITING.md. Every argument that is text is escaped here.
import { ICONS } from 'fire-design/fire/js/icons.js';
import { t, tHtml } from '../i18n/index.mjs';
export const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const e = escapeHtml;
// Preserve exact text for copying while allowing unusually long, unspaced labels to wrap.
export const breakableText = text => String(text).split(/(\S{36,})/u)
    .map((part, index) => index % 2 ? part.match(/.{1,24}/gu).map(e).join('<wbr>') : e(part)).join('');
export const attrs = (pairs = {}) => Object.entries(pairs).filter(([, v]) => v !== undefined && v !== null && v !== false)
    .map(([k, v]) => v === true ? ` ${k}` : ` ${k}="${e(v)}"`).join('');
// Lucide icons from Fire's set, inline (Fire's own <i data-icon> needs its JavaScript).
export function icon(name, size) {
    if (!Object.hasOwn(ICONS, name)) throw new Error(`Unknown Fire icon: ${name}`);
    return `<svg class="fd-icon" viewBox="0 0 24 24"${size ? ` data-size="${size}"` : ''} aria-hidden="true">${ICONS[name]}</svg>`;
}
export { dotLogo, dotMark } from './dots.mjs';
// The auth reference's left-aligned stack inside the auth-centered card.
export const heading = (title, description = '', { lead = '', muted = true, ...options } = {}) =>
    `<header class="fd-stack im-auth-copy" data-gap="2"${attrs(options)}>${lead}<h1 class="fd-h1 im-auth-title">${e(title)}</h1>${description ? `<p class="${muted ? 'fd-muted' : 'fd-body'}">${breakableText(description)}</p>` : ''}</header>`;
export const result = (name, tone, title, description = '', options = {}) =>
    heading(title, description, { ...options, lead: `<span class="fd-tile" data-size="44" data-tone="${tone}">${icon(name)}</span>` });
export const section = (title, description, body) => `<section class="fd-stack" data-gap="3"><div class="fd-stack" data-gap="1"><h2 class="fd-h3">${e(title)}</h2>${description ? `<p class="fd-small fd-muted">${e(description)}</p>` : ''}</div>${body}</section>`;
// A button. `html` is already-safe inner markup (an icon plus escaped text); otherwise `label` is escaped.
export function button(label, { variant, size, block, type = 'submit', icon: name, mark, html, truncate = false, ...rest } = {}) {
    return `<button class="fd-btn"${attrs({ type, 'data-variant': variant, 'data-size': size, 'data-block': block, ...rest })}>${name ? icon(name) : mark ?? ''}<span${truncate ? ' class="fd-truncate"' : ''}>${html ?? e(label)}</span></button>`;
}
export const linkButton = (label, href, { variant, size, block, icon: name, download } = {}) =>
    `<a class="fd-btn"${attrs({ href, 'data-variant': variant, 'data-size': size, 'data-block': block, download })}>${name ? icon(name) : ''}<span>${e(label)}</span></a>`;
export function field({ id, label, hint, error, size, labelAction, ...input }) {
    const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
    const control = input.multiline
        ? `<textarea class="fd-textarea"${attrs({ id, 'data-mono': input.mono, rows: input.rows ?? 6, name: input.name, placeholder: input.placeholder, maxlength: input.maxlength, minlength: input.minlength, required: input.required, disabled: input.disabled, readonly: input.readonly, autofocus: input.autofocus || Boolean(error), spellcheck: input.mono ? 'false' : input.spellcheck, 'aria-invalid': error ? 'true' : undefined, 'aria-describedby': describedBy })}>${e(input.value ?? '')}</textarea>`
        : `<input class="fd-input"${attrs({ id, 'data-size': size, 'aria-invalid': error ? 'true' : undefined, 'aria-describedby': describedBy, type: input.type, name: input.name, value: input.value,
            placeholder: input.placeholder, autocomplete: input.autocomplete, autocapitalize: input.autocapitalize, inputmode: input.inputmode, maxlength: input.maxlength, minlength: input.minlength, pattern: input.pattern,
            required: input.required, disabled: input.disabled, autofocus: input.autofocus || Boolean(error), readonly: input.readonly, spellcheck: input.spellcheck })}>`;
    const caption = `<label class="fd-field-label" for="${e(id)}">${e(label)}</label>`;
    return `<div class="fd-field">${labelAction ? `<div class="fd-row" data-justify="between">${caption}${labelAction}</div>` : caption}${control}${hint ? `<p class="fd-field-hint" id="${e(id)}-hint">${e(hint)}</p>` : ''}${error ? `<p class="fd-field-error" role="alert" id="${e(id)}-error">${icon('circle-alert', 14)}<span>${e(error)}</span></p>` : ''}</div>`;
}
// A 6-digit code in Fire's one-time-code boxes. It is one ordinary input, so the form works without script;
// /imprim/forms.js (FORMS_MODULE in forms.mjs; load it with the page) turns it into the boxes, and the form posts the same `name` either way.
export function otp({ id, label, name, hint, error, autofocus, length = 6 }) {
    const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ') || undefined;
    return `<div class="fd-field"><label class="fd-field-label" for="${e(id)}">${e(label)}</label><div class="fd-otp" data-fd-otp data-length="${length}" role="group" aria-label="${e(label)}"><input${attrs({ id, name,
        inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: length, pattern: `[0-9]{${length}}`, required: true, autofocus, 'aria-invalid': error ? 'true' : undefined, 'aria-describedby': describedBy })}></div>${
        hint ? `<p class="fd-field-hint" id="${e(id)}-hint">${e(hint)}</p>` : ''}${error ? `<p class="fd-field-error" role="alert" id="${e(id)}-error">${icon('circle-alert', 14)}<span>${e(error)}</span></p>` : ''}</div>`;
}
// Fire's forms.js puts this mark in an empty box (fire/js/forms.js, CHECK_SVG) and keeps one already there. Server
// pages that load no Fire JavaScript (consent) render it themselves, or a ticked box shows no tick.
const CHECK_MARK = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path class="fd-check-tick" pathLength="1" d="M4.25 8.5l2.5 2.5 5-5.5"/><path class="fd-check-dash" pathLength="1" d="M4.5 8h7"/></svg>';
// As with button(), html is already-safe label markup.
export const checkbox = (name, label, { value = '1', checked, required, html } = {}) =>
    `<label class="fd-checkbox"><input type="checkbox"${attrs({ name, value, checked, required })}><span class="fd-checkbox-box">${CHECK_MARK}</span><span class="fd-checkbox-text"><span class="fd-checkbox-label">${html ?? e(label)}</span></span></label>`;
export const radio = (name, label, { value, checked, required, description } = {}) =>
    `<label class="fd-radio"><input type="radio"${attrs({ name, value, checked, required })}><span class="fd-radio-box"></span><span class="fd-radio-text"><span class="fd-radio-label">${breakableText(label)}</span>${description ? `<span class="fd-radio-desc">${e(description)}</span>` : ''}</span></label>`;
export const hidden = (name, value) => `<input type="hidden" name="${e(name)}" value="${e(value ?? '')}">`;
const TONE_ICON = { danger: 'circle-alert', warning: 'triangle-alert', success: 'circle-check', info: 'info' };
export const callout = (title, body = '', { tone, role = tone === 'danger' ? 'alert' : 'note' } = {}) =>
    `<div class="fd-callout"${attrs({ 'data-tone': tone, role })}>${icon(TONE_ICON[tone] || 'info').replace('class="fd-icon"', 'class="fd-icon fd-callout-icon"')}<div class="fd-callout-content">${title ? `<p class="fd-callout-title">${e(title)}</p>` : ''}${body ? `<p class="fd-callout-body">${e(body)}</p>` : ''}</div></div>`;
// Where a page's script reports a failure (sign-in.js, passkey.js): a danger notice, hidden until there is a message.
export const messageBox = (title = '', body = '', { tone = 'danger', role = tone === 'danger' ? 'alert' : 'status' } = {}) => {
    const shown = Boolean(title || body);
    return callout('', '', { tone, role })
        .replace('<div class="fd-callout"', `<div class="fd-callout" id="message-box" tabindex="-1"${shown ? '' : ' hidden'}`)
        .replace('<div class="fd-callout-content"></div>', `<div class="fd-callout-content"><p class="fd-callout-title" id="message-title"${title ? '' : ' hidden'}>${e(title)}</p><p class="fd-callout-body" id="message">${e(body)}</p></div>`);
};
// A settings row: title and description on the left, a control (already-safe markup) on the right.
export const setting = (title, description, control = '') => `<div class="fd-setting"><div class="fd-setting-text"><h3 class="fd-setting-title">${e(title)}</h3>${description ? `<p class="fd-setting-desc">${description}</p>` : ''}</div>${control ? `<div class="fd-setting-control">${control}</div>` : ''}</div>`;
// Key-value pairs; values are already-safe markup. fd-kv-value is a flex row, so mixed text and code go in one fd-kv-text.
export const kv = (pairs, cols = 2) => `<dl class="fd-kv" data-cols="${cols}">${pairs.map(([key, value]) => `<div class="fd-kv-item"><dt class="fd-kv-key">${e(key)}</dt><dd class="fd-kv-value"><span class="fd-kv-text">${value}</span></dd></div>`).join('')}</dl>`;
// A list in a card. Each row: { title, desc, meta, trail } where desc, meta and trail are already-safe markup.
export const list = (label, rows, { divided = false } = {}) => `<ul class="fd-list"${divided ? ' data-divided' : ' data-card'} aria-label="${e(label)}">${rows.map(row => `<li class="fd-list-row"><div class="fd-list-body"><span class="fd-list-title">${e(row.title)}</span>${row.desc ? `<span class="fd-list-desc">${row.desc}</span>` : ''}</div>${row.meta ? `<span class="fd-list-meta">${row.meta}</span>` : ''}${row.trail ? `<div class="fd-list-trail">${row.trail}</div>` : ''}</li>`).join('')}</ul>`;
export const empty = (title, text, action = '') => `<div class="fd-empty" data-size="sm"><h3 class="fd-empty-title">${e(title)}</h3><p class="fd-empty-text">${e(text)}</p>${action ? `<div class="fd-empty-actions">${action}</div>` : ''}</div>`;
export const status = (label, tone) => `<span class="fd-status"${attrs({ 'data-tone': tone })}>${e(label)}</span>`;
export const badge = (label, tone) => `<span class="fd-badge"${attrs({ 'data-tone': tone })}>${e(label)}</span>`;
export const code = value => `<code class="fd-code">${e(value)}</code>`;
// A table: headers are text; cells are already-safe markup.
export const table = (label, headers, rows) => `<div class="fd-table-wrap"><div class="fd-table-scroll"><table class="fd-table" aria-label="${e(label)}"><thead><tr>${headers.map(h => `<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div></div>`;
export const actions = (...buttons) => `<div class="fd-form-actions">${buttons.join('')}</div>`;
// "or" between two ways to do one thing.
export const orDivider = (env, hidden = false) => { const or = e(t(env, 'or')); return `<div class="fd-row" data-gap="3" role="separator" aria-label="${or}"${attrs({ hidden })}><hr class="fd-divider fd-grow"><span class="fd-eyebrow">${or}</span><hr class="fd-divider fd-grow"></div>`; };
export const cardNote = html => `<p class="fd-small fd-muted im-auth-copy">${html}</p>`;
export const small = text => `<p class="fd-small fd-muted">${e(text)}</p>`;
// One-time recovery codes in Fire's fd-codes part, as the account app shows them. Copy all and Download come from
// Fire's forms.js (FORMS_MODULE), which the page loads; until it runs they stay hidden and the codes are selectable
// text. passkey.js fills an empty list after a first passkey; tests/support/admin.mjs reads the codes from this markup.
export const recoveryCodes = (env, codes, { id = 'recovery-codes', level = 2 } = {}) => {
    if (![2, 3, 4].includes(level)) throw new Error('A recovery codes heading level is 2, 3 or 4.');
    const action = (label, name) => button(t(env, label), { type: 'button', variant: 'outline', size: 'sm', [name]: true });
    return `<section class="fd-codes" data-fd-codes data-filename="imprim-recovery-codes.txt" id="${e(id)}" aria-labelledby="${e(id)}-title">`
        + `<div class="fd-codes-head"><h${level} class="fd-codes-title" id="${e(id)}-title">${e(t(env, 'Recovery codes'))}</h${level}>`
        + `<div class="fd-codes-actions">${action('Copy all', 'data-fd-codes-copy')}${action('Download', 'data-fd-codes-download')}</div></div>`
        + `<ol class="fd-codes-list">${codes.map(code => `<li class="fd-codes-item"><code>${e(code)}</code></li>`).join('')}</ol>`
        + `<p class="fd-codes-note">${e(t(env, 'Keep them in a password manager or somewhere offline. Anyone with a code can pass this step.'))}</p></section>`;
};

export function appRows(label, apps) {
    const rows = apps.map(({ name, initial, summary, mark, href }) => `<li class="fd-list-row">
<span class="fd-list-lead" data-tone="accent" aria-hidden="true">${mark
        ? `<img src="/assets/brand/${e(mark)}" alt="">` : e(initial)}</span>
<div class="fd-list-body"><a class="fd-list-link" href="${e(href)}"><div class="fd-list-title">${breakableText(name)}</div></a>${summary ? `<span class="fd-list-desc">${breakableText(summary)}</span>` : ''}</div>
<span class="fd-list-trail fd-list-chevron">${icon('chevron-right')}</span></li>`).join('');
    return `<section class="fd-stack" data-gap="1"><h2 class="fd-label" id="app-list-title">${e(label)}</h2>
<ul class="fd-list" data-divided data-interactive aria-labelledby="app-list-title">${rows}</ul></section>`;
}

export function accountLine(env, email, { id, csrf } = {}) {
    const label = `<p class="fd-body">${tHtml(env, 'Signed in as {email}', { email: { html: breakableText(email) } })}</p>`;
    if (!id) return label;
    return `<div class="fd-row" data-wrap data-gap="2">${label}<form method="post" action="/switch-account">
${hidden('request_id', id)}${hidden('csrf', csrf)}<button class="fd-btn-text" data-tone="accent" type="submit">${e(t(env, 'Not you?'))}</button></form></div>`;
}
export const decisionActions = (...buttons) =>
    `<div class="fd-grid" data-cols="2" data-min="md" data-gap="2">${buttons.join('')}</div>`;
