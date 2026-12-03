import assert from 'node:assert/strict';
import test from 'node:test';
import german from '../apps/server/src/i18n/de.mjs';

const informalPronoun = /(?<!\p{L})(?:du|dich|dir|dein\p{L}*)(?!\p{L})/iu;
const informalImperative = /(?:^|[.!?…\n])\s*[„»“"']*\s*(?:bestätige|erstelle|fordere|frag(?:e)?|füge|geh(?:e)?|gib|melde|nutze|öffne|prüfe|schließe|starte|verbinde|versuch(?:e)?|verwende|wähle|warte|wechsle|wende)(?!\p{L})/iu;

test('German catalogue addresses the reader formally', () => {
    for (const [id, translation] of Object.entries(german)) {
        const forms = typeof translation === 'string' ? [translation] : Object.values(translation);
        for (const text of forms) {
            const copy = text.replace(/<\/?\d+>/g, '');
            assert.doesNotMatch(copy, informalPronoun, id);
            assert.doesNotMatch(copy, informalImperative, id);
        }
    }
});
