import { focusQuiet, overlays } from 'fire-design';
import { ApiError, api } from '../../lib/api';
import { t } from '../../lib/i18n';
import { AccountScreen, post, success } from './account-screen';
import { hasSecondFactor, overview, passwordTitle, type Actions, type Security } from './security-overview';
import { setupView, passwordView, recoveryView, type Setup } from './security-setup';
import { createPasskey, namePasskey, type AddedPasskey } from './security-passkeys';
import { SecurityChanges, type Recovery } from './security-changes';
import type { LoadingPreset } from '../loading';

type Step = { setup: Setup } | { recovery: string[]; regenerated: boolean; nextPasskey?: AddedPasskey } | { passkey: AddedPasskey } | 'password';

class ScreenSecurity extends AccountScreen<Security> {
  protected readonly skeleton: readonly LoadingPreset[] = [{ name: 'list', options: { rows: 4 } }];
  static override properties = { step: { state: true } };
  declare private step: Step | undefined;
  private code = '';
  private passkeyRequest?: AbortController;
  private readonly changes = new SecurityChanges(this, () => this.load(false), this.mutationError, result => this.showCodes(result, true));

  protected override read() {
    return api<Security>('/v1/account/security');
  }

  override disconnectedCallback() {
    this.passkeyRequest?.abort();
    this.step = undefined;
    super.disconnectedCallback();
  }

  private show(step?: Step) {
    this.changes.confirmation.clear();
    this.code = '';
    this.step = step;
    void this.updateComplete.then(() => {
      const heading = this.querySelector('h1');
      if (heading) focusQuiet(heading);
    });
  }

  private done = () => {
    this.show();
    void this.load();
  };

  private showCodes(result: Recovery, regenerated: boolean) {
    if (!this.isConnected) return;
    if (result.recovery_codes.length) this.show({ recovery: result.recovery_codes, regenerated });
    else this.done();
  }

  private confirm = (event: SubmitEvent) => {
    event.preventDefault();
    if (!this.step || typeof this.step !== 'object' || !('setup' in this.step)) return;
    const { factor_id } = this.step.setup;
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const code = this.code;
    void this.mutate(async () => {
      const result = await post<Recovery>('mfa/confirm', { factor_id, name: fields.get('name'), code });
      if (this.isConnected) success(t('Second step is on'));
      this.showCodes(result, false);
    });
  };

  private savePassword = (event: SubmitEvent) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const body = Object.fromEntries(new FormData(form));
    void this.mutate(async () => {
      await post('password', body);
      if (!this.isConnected) return;
      form.reset();
      success(t('Password saved'), t('Your other sessions were signed out.'));
      this.done();
    });
  };

  private actions: Actions = {
    start: () => this.mutate(async () => {
      this.changes.confirmation.clear();
      const setup = await post<Setup>('mfa/start');
      if (this.isConnected) this.show({ setup });
    }),
    passkey: () => {
      void this.mutate(async () => {
        this.changes.confirmation.clear();
        const controller = this.passkeyRequest = new AbortController();
        try {
          const result = await createPasskey(controller.signal).catch((error: unknown) => {
            if (error instanceof ApiError) throw error;
            if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name)) {
              if (this.isConnected) overlays.toast({ title: t('No passkey was used. Try again or choose another way.'), tone: 'neutral' });
              return null;
            }
            throw new ApiError(400, 'passkey_failed', t('That passkey didn’t work. Try again or choose another way.'));
          });
          if (this.isConnected && result) {
            success(t('Passkey added'));
            if (result.recovery_codes.length) {
              this.show({ recovery: result.recovery_codes, regenerated: false, nextPasskey: result });
            } else {
              this.show({ passkey: result });
            }
          }
        } finally {
          this.passkeyRequest = undefined;
        }
      });
    },
    password: () => this.show('password'),
  };

  private savePasskeyName(passkey: AddedPasskey, event: SubmitEvent) {
    event.preventDefault();
    const name = new FormData(event.currentTarget as HTMLFormElement).get('name');
    return this.mutate(async () => {
      await post('passkeys/rename', { id: passkey.id, name });
      this.done();
    });
  }

  protected override render() {
    if (this.step === 'password' && this.data) return this.page(passwordTitle(this.data.password), t('Use it to sign in to apps that offer passwords.'),
      data => passwordView(data.password, this.pending, () => this.show(), this.savePassword));
    const step = this.step;
    if (step && typeof step === 'object') {
      if ('setup' in step) return this.page(t('Add an authenticator app'), t('Scan the code, then enter the 6-digit code your app shows.'),
        () => setupView(step.setup, this.pending, () => this.show(), this.confirm, event => { this.code = event.detail.value; }));
      if ('passkey' in step) return this.page(t('Name your passkey'), '',
        () => namePasskey(step.passkey, this.pending, event => this.savePasskeyName(step.passkey, event), this.done));
      return this.page(step.regenerated ? t('New recovery codes') : t('Save these recovery codes now'),
        step.regenerated ? t('Your old codes stopped working. Save these before you leave.') : t('They are shown once. Each code signs you in one time.'),
        () => recoveryView(step.recovery, () => step.nextPasskey ? this.show({ passkey: step.nextPasskey }) : this.done()));
    }
    const status = this.data ? (hasSecondFactor(this.data) ? t('Second step is on.') : t('Second step is off.')) : '';
    return this.page(t('Security'), status, data => overview(data, this.pending, this.actions, this.changes));
  }
}
customElements.define('screen-security', ScreenSecurity);
