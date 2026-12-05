import 'fire-design/fire/components/tweaks.css';
import { html, nothing, type PropertyValues } from 'lit';
import { forms, overlays } from 'fire-design';
import { keyed } from 'lit/directives/keyed.js';
import { ApiError, api } from '../../../lib/api';
import { icon } from '../../../lib/icon';
import { onBeforeLeave } from '../../../lib/router';
import { setting } from '../../page-layout';
import { AdminRealmScreen } from '../realm-screen';
import { failed, formData, notice } from '../realm-ui';
import { collect, copyFields, languageFields, nameFields } from './fields';
import { openLookPreview } from './look';
import { signatureFields } from './signature';
import { encodeFile, logoFields, releaseLogoPreviews } from './logos';
import type { Asset, BrandResponse, Branding, Look } from './types';
import { brandingTabs, leaveDialog, specimen, type Section } from './view';
import type { LoadingPreset } from '../../loading';

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return '{' + entries.map(([key, entry]) => JSON.stringify(key) + ':' + stableJson(entry)).join(',') + '}';
  }
  return JSON.stringify(value);
}

class BrandingScreen extends AdminRealmScreen<BrandResponse> {
  protected readonly skeleton: readonly LoadingPreset[] = [{ name: 'form', options: { count: 5 } }];
  static override properties = {
    assetDraft: { state: true }, lookPending: { state: true }, look: { state: true }, reset: { state: true },
    previewCopy: { state: true }, dirty: { state: true }, saveError: { state: true },
  };
  private section: Section = 'look';
  declare private assetDraft: Branding;
  declare private lookPending: boolean;
  declare private reset: number;
  declare private look: Look;
  declare private previewCopy: Pick<Branding, 'name' | 'copy'>;
  declare private dirty: boolean;
  declare private saveError: string | undefined;
  private baseline?: string;
  private previewLife?: AbortController;
  private tweaks?: Awaited<ReturnType<typeof openLookPreview>>;
  private unregisterLeave?: () => void;
  private leavePending = false;
  protected heading = 'Branding';
  protected override get description() { return 'How sign-in, consent and account pages look for this realm. Apps can override it.'; }
  protected endpoint() { return '/admin/api/branding'; }

  constructor() {
    super();
    this.assetDraft = {};
    this.look = {};
    this.reset = 0;
    this.previewCopy = {};
    this.dirty = false;
  }

  override connectedCallback() {
    super.connectedCallback();
    addEventListener('beforeunload', this.beforeUnload);
    this.unregisterLeave = onBeforeLeave(this.confirmLeave);
  }

  override disconnectedCallback() {
    removeEventListener('beforeunload', this.beforeUnload);
    this.unregisterLeave?.();
    this.unregisterLeave = undefined;
    this.leavePending = false;
    this.previewLife?.abort();
    releaseLogoPreviews(this);
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues) {
    super.willUpdate(changed);
    if (changed.has('data') && this.data) {
      this.assetDraft = this.data.branding;
      this.previewCopy = { name: this.data.branding.name, copy: this.data.branding.copy };
      this.look = this.data.branding.look ?? {};
      this.dirty = false;
      this.saveError = undefined;
      this.baseline = undefined;
      const address = new URL(location.href);
      if (address.searchParams.get('saved') === '1') {
        address.searchParams.delete('saved');
        history.replaceState(history.state, '', address);
        notice('Branding saved', 'Sign-in pages use it within 5 minutes.');
      }
    }
  }

  protected override updated(changed: PropertyValues) {
    super.updated(changed);
    if (this.data && !this.baseline) {
      const form = this.querySelector<HTMLFormElement>('form.fd-form');
      if (form) this.baseline = stableJson(collect(new FormData(form), this.assetDraft, this.look));
    }
  }

  private beforeUnload = (event: BeforeUnloadEvent) => {
    if (!this.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  };

  private confirmLeave = (): boolean | Promise<boolean> => {
    if (!this.dirty) return true;
    if (this.leavePending) return false;
    const dialog = this.querySelector<HTMLDialogElement>('#branding-leave-dialog');
    if (!dialog) return true;
    return new Promise<boolean>(resolve => {
      this.leavePending = true;
      const done = () => {
        this.leavePending = false;
        const leave = dialog.returnValue === 'leave';
        if (leave) this.dirty = false;
        resolve(leave);
      };
      dialog.addEventListener('close', done, { once: true });
      if (!overlays.openDialog(dialog)) {
        dialog.removeEventListener('close', done);
        this.leavePending = false;
        resolve(true);
      }
    });
  };

  private syncDirty() {
    if (!this.data || !this.baseline) { this.dirty = false; return; }
    const form = this.querySelector<HTMLFormElement>('form.fd-form');
    if (!form) { this.dirty = false; return; }
    this.dirty = stableJson(collect(new FormData(form), this.assetDraft, this.look)) !== this.baseline;
  }

  private editLook = async (edit: (tweaks: NonNullable<BrandingScreen['tweaks']>) => void) => {
    if (!this.data || this.lookPending) return;
    this.lookPending = true;
    try {
      if (!this.tweaks) {
        this.previewLife = new AbortController();
        this.tweaks = await openLookPreview(this.look, look => {
          this.look = look;
          this.saveError = undefined;
          this.syncDirty();
        }, this.previewLife.signal);
      }
      if (this.tweaks) edit(this.tweaks);
    } catch (error) {
      if (this.isConnected) failed(error);
    } finally {
      this.lookPending = false;
    }
  };

  private openTweaks = (event: MouseEvent) => {
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    void this.editLook(tweaks => tweaks.toggle(trigger));
  };

  private changeLogo = async (event: CustomEvent<{ value: File[] }>, slot: Asset) => {
    if (this.pending) return;
    const file = event.detail.value[0];
    if (!file) {
      this.removeLogo(slot);
      return;
    }
    const zone = event.currentTarget as HTMLElement;
    this.pending = true;
    try {
      const { id } = await api<{ id: string }>('/admin/api/branding/assets', { method: 'POST',
        body: { content_type: file.type, data: await encodeFile(file) } });
      if (!this.isConnected) return;
      forms.setFileProgress(zone, 100, { message: 'Uploaded' });
      this.assetDraft = { ...this.assetDraft, [slot]: id };
      this.saveError = undefined;
      this.syncDirty();
      notice('Logo uploaded', 'Save branding to use it.');
    } catch (error) {
      forms.setFileProgress(zone, 0, { state: 'error', message: 'Upload failed' });
      if (this.isConnected) failed(error);
    } finally {
      this.pending = false;
    }
  };

  private removeLogo = (slot: Asset) => {
    const draft = { ...this.assetDraft };
    delete draft[slot];
    this.assetDraft = draft;
    this.saveError = undefined;
    this.syncDirty();
  };

  private discard = () => {
    if (!this.data) return;
    this.previewLife?.abort();
    releaseLogoPreviews(this);
    this.tweaks = undefined;
    this.assetDraft = this.data.branding;
    this.previewCopy = { name: this.data.branding.name, copy: this.data.branding.copy };
    this.look = this.data.branding.look ?? {};
    this.dirty = false;
    this.saveError = undefined;
    this.baseline = undefined;
    this.reset++;
  };

  private onFormChange = (event: Event) => {
    this.saveError = undefined;
    const target = event.target;
    if (target instanceof HTMLInputElement && (target.name === 'name' || target.name.startsWith('copy.')) && target.form) {
      const { name, copy } = collect(new FormData(target.form), this.assetDraft, this.look);
      this.previewCopy = { name, copy };
    }
    this.syncDirty();
  };

  private save = async (event: SubmitEvent) => {
    event.preventDefault();
    if (this.pending || this.lookPending || !this.data) return;
    const branding = collect(formData(event), this.assetDraft, this.look);
    this.pending = true;
    this.saveError = undefined;
    try {
      await api(this.endpoint(), { method: 'POST', body: { branding, version: this.data.version } });
      if (this.isConnected) {
        this.dirty = false;
        location.replace('/admin/branding?saved=1');
      }
    } catch (error) {
      if (this.isConnected && !(error instanceof ApiError && error.redirecting)) {
        this.saveError = error instanceof ApiError ? error.description : 'The request could not be completed.';
        void this.updateComplete.then(() => this.querySelector<HTMLElement>('.im-save-error')?.scrollIntoView({ block: 'center' }));
      }
    } finally {
      this.pending = false;
    }
  };

  protected content({ branding }: BrandResponse) {
    const panels = {
      look: html`<div class="fd-stack" data-gap="3">
        ${setting('Appearance', 'Preview the palette, type set and dials before saving.', html`<button class="fd-btn" data-variant="outline" type="button" data-fd-tweaks-open aria-expanded="false"
          ?disabled=${this.lookPending || this.pending} @click=${this.openTweaks}>${icon('sliders-horizontal')}<span>Open tweaks</span></button>`)}
        ${signatureFields(this.look, this.lookPending || this.pending, signature => void this.editLook(tweaks => tweaks.set({ signature })))}
      </div>`,
      // Seed the rows from the saved brand. Fire owns the preview until Save or Discard.
      logos: logoFields(branding, this.view.session.realm.display_name, this.pending, this.changeLogo),
      name: html`<div class="fd-stack" data-gap="4">${nameFields(branding)}</div>`,
      languages: languageFields(branding),
      words: html`<p class="fd-muted">Leave a field empty to use the built-in words in that language.</p>${copyFields(branding)}`,
    };
    return html`${keyed(this.reset, html`<div class="fd-split">
      <div class="fd-split-main">
        <form class="fd-form" data-size="full" method="post" novalidate @submit=${this.save} @input=${this.onFormChange} @change=${this.onFormChange}>
          ${brandingTabs(this.section, panels, section => { this.section = section; }, this.pending)}
          ${this.saveError ? html`
            <div class="im-save-error"><div class="fd-callout" data-tone="danger" role="alert"><i class="fd-callout-icon" data-icon="circle-alert" aria-hidden="true"></i><div class="fd-callout-content">
              <p class="fd-callout-title">Change could not be saved</p><p class="fd-callout-body">${this.saveError}</p></div></div></div>` : nothing}
          <div class="fd-form-actions" data-variant="sticky">
            ${this.dirty ? html`<span class="fd-form-actions-text">Unsaved changes</span>` : nothing}
            <button type="button" class="fd-btn" data-variant="ghost" ?disabled=${this.pending || this.lookPending}
              @click=${this.discard}>Discard changes</button>
            <button type="submit" class="fd-btn" data-variant="primary" ?disabled=${this.pending || this.lookPending}>Save branding</button>
          </div>
        </form>
      </div>
      <aside class="fd-panel" aria-label="Sign-in preview">
        <div class="fd-panel-body">${specimen({ ...this.assetDraft, ...this.previewCopy }, this.view.session.realm.display_name)}</div>
      </aside>
    </div>`)}${leaveDialog()}`;
  }
}

customElements.define('screen-branding', BrandingScreen);
