import { LitElement } from 'lit';
import { init } from 'fire-design';
import { createFireLight } from 'fire-design/app-shell/screen';

/**
 * Light-DOM Lit base class for every screen and shell component (from `fire-design/app-shell/screen`).
 * Marks each host with `data-lit-host` (`display: contents` via `fire-design/app-shell/css`) and runs Fire's `init(this)` after updates.
 */
export const FireLight = createFireLight({ LitElement, init });
