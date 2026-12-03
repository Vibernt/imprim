import assert from 'node:assert/strict';

export async function assertHostedAlignment(page, { footer = false } = {}) {
    await page.evaluate(() => document.fonts.ready);
    const alignment = await page.evaluate(() => {
        const card = document.querySelector('.im-sign-in-card');
        const css = getComputedStyle(card);
        const edge = card.getBoundingClientRect().left + parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth);
        const visible = element => element.getClientRects().length > 0;
        const children = [...card.querySelectorAll('h1, header p, .fd-tile, .fd-field-label, .fd-field-error, .fd-callout, p.fd-small, :scope > .fd-link, .fd-card-foot > .fd-link')]
            .filter(visible);
        const lines = children.filter(el => el.matches('h1')).map(el => {
            const range = new Range();
            range.selectNodeContents(el);
            return [...range.getClientRects()].filter(rect => rect.width > 0).length;
        });
        const links = [...document.querySelectorAll('.im-legal-links a')].filter(visible);
        const legal = document.querySelector('.im-legal-name');
        return {
            aligned: children.map(element => ({ text: element.textContent, offset: element.getBoundingClientRect().left - edge })),
            headings: lines,
            overflow: document.documentElement.scrollWidth > innerWidth,
            legalBottom: legal?.getBoundingClientRect().bottom,
            linkRows: links.map(link => link.getBoundingClientRect().top)
        };
    });
    assert.equal(alignment.overflow, false);
    for (const element of alignment.aligned) assert.ok(Math.abs(element.offset) <= 1, JSON.stringify(element));
    const { width } = page.viewportSize();
    assert.ok(alignment.headings.length > 0);
    assert.ok(alignment.headings.every(line => line <= (width >= 390 ? 1 : 2)), JSON.stringify(alignment.headings));
    if (footer) {
        assert.equal(alignment.linkRows.length, 3);
        assert.ok(alignment.linkRows.every(top => Math.abs(top - alignment.linkRows[0]) <= 1), JSON.stringify(alignment.linkRows));
        if (width < 600) assert.ok(alignment.legalBottom <= alignment.linkRows[0]);
    }
}
