/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// Run this expression in the real, settled page (fonts ready, DPR1), then
// persist { records: [{ scenario, currency, ...measurement }] }. Collection
// deliberately runs separately from Node on memory-constrained QA hosts.
export const financeGeometryExpression = `(() => {
  const labels = ['内存用量', '硬盘用量', '含溢价总价值', '累计流量', '实时上行', '实时下行'];
  const bounds = e => e.getBoundingClientRect().toJSON();
  const runs = e => {
    const range = document.createRange(); range.selectNodeContents(e);
    return [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0).map(r => r.toJSON());
  };
  const cards = labels.map(label => {
    const heading = [...document.querySelectorAll('span')].find(e => e.textContent.trim() === label);
    const card = heading?.closest('[data-slot="card"]');
    const value = card?.querySelector('.tabular-nums');
    if (!card || !value) throw new Error('Missing summary: ' + label);
    const chain = []; for (let e = value; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      chain.push({ tag: e.tagName, className: e.className, box: bounds(e), overflowX: s.overflowX,
        overflowY: s.overflowY, textOverflow: s.textOverflow, visibility: s.visibility,
        opacity: s.opacity, display: s.display, clipPath: s.clipPath, fontSize: s.fontSize,
        minWidth: s.minWidth, flexShrink: s.flexShrink, flexWrap: s.flexWrap });
      if (e === card) break;
    }
    return { label, text: value.textContent.trim(), owner: bounds(card), rects: runs(value), chain };
  });
  return { url: location.href, viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
    scrollX, scrollY, clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
    cards, fixture: window.__qa_fixture, errors: window.__qa_errors || [] };
})()`

const input = process.env.QA_FINANCE_GEOMETRY
const records = input ? JSON.parse(await readFile(input, 'utf8')).records : []
const symbols = { CNY: '¥', MXN: 'Mex$', CHF: 'CHF', NZD: 'NZ$' }
function intersection(a, b) {
  return {
    x: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
    y: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
  }
}

test('UI-FINANCE-001 real-browser evidence is explicitly supplied', { skip: !input && 'Set QA_FINANCE_GEOMETRY to fresh real-browser measurements; no browser PASS inferred' }, () => {
  assert.ok(records.length > 0, 'nonempty browser collection')
  assert.ok(records.some(r => r.scenario === 'boundary' && r.currency === 'MXN' && r.viewport.width === 1024), 'exact reported 1024px case is required')
  assert.ok(records.some(r => r.scenario === 'boundary' && r.currency === 'MXN' && r.viewport.width === 390), 'exact reported phone case is required')
  if (process.env.QA_FINANCE_MATRIX === '1') {
    const cases = [['boundary', 'CNY'], ['boundary', 'MXN'], ['boundary', 'CHF'], ['boundary', 'NZD'], ['exact', 'CNY'], ['long', 'CNY'], ['multi', 'USD'], ['multi', 'JPY']]
    const viewports = [[390, 844], [768, 844], [780, 380], [820, 844], [900, 844], [1024, 844], [1440, 1000]]
    const actual = records.map(r => `${r.scenario}/${r.currency}/${r.viewport.width}/${r.viewport.height}`)
    assert.equal(new Set(actual).size, actual.length, 'no duplicate measurements')
    for (const [scenario, currency] of cases) {
      for (const [width, height] of viewports)
        assert.ok(actual.includes(`${scenario}/${currency}/${width}/${height}`), `missing matrix cell ${scenario}/${currency}/${width}/${height}`)
    }
  }
})

for (const record of records) {
  const { scenario, currency, viewport, cards } = record
  test(`UI-FINANCE-001 ${scenario}/${currency} ${viewport.width}x${viewport.height}: full readable amount stays in its owner and clear of every peer`, () => {
    assert.equal(viewport.dpr, 1)
    assert.equal(viewport.scrollX, 0)
    assert.equal(viewport.scrollY, 0)
    assert.ok(viewport.scrollWidth <= viewport.clientWidth, 'no page horizontal overflow')
    assert.equal(cards.length, 6)
    assert.deepEqual(record.errors, [], 'no console or runtime errors')
    const amount = cards.find(c => c.label === '含溢价总价值')
    const expected = scenario === 'boundary' ? `${symbols[currency]}99,999.99` : record.expected
    assert.ok(expected, 'fixture expected text must be explicit')
    assert.equal(amount.text, expected, 'all currency characters and digits remain intact, no compact rounding or ellipsis')
    assert.ok(amount.rects.length > 0)
    for (const style of amount.chain) {
      assert.ok(!['hidden', 'clip', 'scroll', 'auto'].includes(style.overflowX), `no horizontal clipping: ${style.className}`)
      assert.ok(!['hidden', 'clip'].includes(style.overflowY), `no vertical clipping: ${style.className}`)
      assert.notEqual(style.textOverflow, 'ellipsis', 'no ellipsis-only fix')
      assert.equal(style.visibility, 'visible')
      assert.notEqual(style.display, 'none')
      assert.ok(Number(style.opacity) > 0)
      assert.equal(style.clipPath, 'none')
    }
    // No rounding tolerance: every positive-area text fragment must stay in
    // the owner in both dimensions, not just the span's nominal flex box.
    for (const fragment of amount.rects) {
      const contained = fragment.left >= amount.owner.left && fragment.right <= amount.owner.right
        && fragment.top >= amount.owner.top && fragment.bottom <= amount.owner.bottom
      assert.ok(contained, `amount Range escapes owner: ${JSON.stringify({ fragment, owner: amount.owner })}`)
      for (const peer of cards.filter(c => c !== amount)) {
        const cardHit = intersection(fragment, peer.owner)
        assert.ok(!(cardHit.x > 0 && cardHit.y > 0), `amount intersects ${peer.label} card: ${JSON.stringify(cardHit)}`)
        for (const peerFragment of peer.rects) {
          const hit = intersection(fragment, peerFragment)
          assert.ok(!(hit.x > 0 && hit.y > 0), `amount intersects ${peer.label} value: ${JSON.stringify(hit)}`)
        }
      }
    }
    // Keep the pre-existing five metrics at their exact original sizes.
    for (const peer of cards.filter(c => c !== amount))
      assert.equal(peer.chain[0].fontSize, viewport.width < 768 ? '16px' : '24px', `${peer.label} original size`)
    assert.equal(amount.chain[0].fontSize, viewport.width < 1024 ? '16px' : '24px', 'retain the original numeric amount size, including long prefixes')
    if (record.extra && ['MXN', 'CHF', 'NZD'].includes(currency)) {
      const { amountLeafRuns, headingRuns, currencyCode } = record.extra
      assert.equal(currencyCode?.text, currency, 'the full ISO currency code also stays visible')
      const groups = [...amountLeafRuns, ...currencyCode.runs]
      for (const group of groups) {
        for (const run of group.rects) {
          assert.ok(run.left >= amount.owner.left && run.right <= amount.owner.right
            && run.top >= amount.owner.top && run.bottom <= amount.owner.bottom, 'each prefix/digit/ISO-code glyph run stays in the owner')
          for (const heading of headingRuns.flatMap(group => group.rects)) {
            const hit = intersection(run, heading)
            assert.ok(!(hit.x > 0 && hit.y > 0), 'finance text must not overlap its heading')
          }
        }
      }
      for (let i = 0; i < groups.length; i++) {
        for (const other of groups.slice(i + 1)) {
          for (const a of groups[i].rects) {
            for (const b of other.rects) {
              const hit = intersection(a, b)
              assert.ok(!(hit.x > 0 && hit.y > 0), 'prefix, full digits and ISO code remain visually separate')
            }
          }
        }
      }
    }
  })
}
