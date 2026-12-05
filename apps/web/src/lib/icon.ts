import { html, nothing, type TemplateResult } from 'lit';
import type { IconName } from 'fire-design';
import { createViewHelpers } from 'fire-design/app-shell/chrome';

const view = createViewHelpers({ html, nothing, iconMode: 'svg' });

export const icon = (name: IconName) => view.icon(name) as TemplateResult;
