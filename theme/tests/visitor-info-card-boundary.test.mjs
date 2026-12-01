/* eslint-disable test/no-import-node-test */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// Evaluate in a real, settled browser page; save { records: [...] } separately.
// Synthetic loopback dist evidence is not embedded-binary acceptance.
export const visitorGeometryExpression = `(() => {
  const toggle = document.querySelector('button[aria-controls][aria-label$="访客信息"]');
  const restore = document.querySelector('button[aria-label="显示访客信息"]');
  const card = toggle?.parentElement.parentElement;
  const wrap = (toggle || restore)?.closest('.fixed');
  const bounds = e => e.getBoundingClientRect().toJSON();
  const rows = [...(card?.querySelectorAll('p') || [])].map(e => {
    const range = document.createRange(); range.selectNodeContents(e);
    const chain = []; for (let p = e; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      chain.push({ box: bounds(p), overflowX: s.overflowX, overflowY: s.overflowY,
        textOverflow: s.textOverflow, visibility: s.visibility, opacity: s.opacity,
        display: s.display, clipPath: s.clipPath, fontSize: s.fontSize });
      if (p === card) break;
    }
    return { text: e.textContent.trim(), box: bounds(e), available: bounds(e.parentElement),
      runs: [...range.getClientRects()].filter(r => r.width && r.height).map(r => r.toJSON()),
      scrollWidth: e.scrollWidth, clientWidth: e.clientWidth, chain };
  });
  const hit = e => {
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { box: bounds(e), text: e.textContent.trim(), hits: [.05,.25,.5,.75,.95].map(f => {
      const x = r.x + r.width * f, y = r.y + r.height / 2;
      const h = document.elementFromPoint(x,y);
      return { x, y, hit: h === e || e.contains(h), tag: h?.tagName,
        visitorButton: h?.closest('button')?.getAttribute('aria-label') };
    }) };
  };
  const row = [...document.querySelectorAll('[class~="group/row"]')].at(-1);
  const grid = row?.querySelector('[style*="grid-template-columns"]');
  return { viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY,
    scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth },
    rows, expanded: toggle?.getAttribute('aria-expanded') === 'true', restore: !!restore,
    card: card ? bounds(card) : null, wrap: wrap ? bounds(wrap) : null,
    footerPaddingBottom: getComputedStyle(document.querySelector('footer')).paddingBottom,
    nestedInteractions: [...(wrap?.querySelectorAll('button') || [])].some(e => e.querySelector('button,a,input,select,textarea')),
    footerLink: hit(document.querySelector('footer a')),
    footerBrand: hit(document.querySelector('footer > div > div')),
    header: bounds(document.querySelector('h1').closest('.sticky')),
    lastRow: row ? bounds(row) : null,
    lastColumn: hit(grid?.lastElementChild), active: { label: document.activeElement?.getAttribute('aria-label'),
      focusVisible: document.activeElement?.matches(':focus-visible') },
    errors: window.__qa_errors || [], storage: window.__qa_storage || [], requests: window.__qa_requests || [] };
})()`

const input = process.env.QA_VISITOR_GEOMETRY
const records = input ? JSON.parse(await readFile(input, 'utf8')).records : []
const viewports = [[390, 844], [780, 380], [1440, 1000]]
function contains(a, b) {
  return b.left >= a.left && b.right <= a.right && b.top >= a.top && b.bottom <= a.bottom
}
function overlaps(a, b) {
  return Math.min(a.right, b.right) > Math.max(a.left, b.left)
    && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)
}

test('BROWSER-FINAL-IPv6-001 expanded full IPv6 is actually readable in its own region', {
  skip: !input && 'Set QA_VISITOR_GEOMETRY to real browser records; no inferred browser PASS',
}, () => {
  const expanded = records.filter(r => r.family === 'ipv6' && r.state === 'expanded')
  for (const [width, height] of viewports)
    assert.ok(expanded.some(r => r.viewport.width === width && r.viewport.height === height), `missing expanded IPv6 ${width}x${height}`)
  for (const record of expanded) {
    const { viewport, rows } = record
    const ip = rows.find(r => r.text === record.ip)
    assert.ok(ip, 'complete original IP remains in the rendered row, not title-only')
    assert.ok(ip.runs.length > 0, 'nonempty visible IPv6 text Range')
    assert.ok(ip.scrollWidth <= ip.clientWidth, `IPv6 still clipped ${viewport.width}: text ${ip.scrollWidth} > available ${ip.clientWidth}`)
    assert.ok(viewport.scrollWidth <= viewport.clientWidth, 'no document horizontal overflow')
    assert.deepEqual(record.errors, [])
    assert.equal(ip.chain[0].fontSize, '12px', 'do not shrink the original IP font')
    for (const style of ip.chain) {
      assert.equal(style.visibility, 'visible')
      assert.notEqual(style.display, 'none')
      assert.ok(Number(style.opacity) > 0)
      assert.equal(style.clipPath, 'none')
      assert.notEqual(style.textOverflow, 'ellipsis', 'expanded IP may not be ellipsized')
      assert.ok(!['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowX), 'no horizontal clipping ancestor')
      assert.ok(!['hidden', 'clip'].includes(style.overflowY), 'no vertical clipping ancestor')
    }
    for (const run of ip.runs) {
      assert.ok(contains(ip.available, run), `IPv6 Range escapes own available region ${JSON.stringify({ run, available: ip.available })}`)
      assert.ok(contains({ left: 0, top: 0, right: viewport.width, bottom: viewport.height }, run), 'IPv6 Range escapes viewport')
      for (const peer of rows.filter(r => r !== ip)) {
        for (const other of peer.runs)
          assert.equal(overlaps(run, other), false, `IPv6 overlaps neighboring ${peer.text}`)
      }
    }
  }
})

test('BROWSER-FINAL-FOOTER-002 page-end branding and last-column pointer targets stay clear in every visitor state', {
  skip: !input && 'Set QA_VISITOR_GEOMETRY to real browser records; no inferred browser PASS',
}, () => {
  const states = ['default', 'expanded', 'hidden', 'restored']
  const families = process.env.QA_VISITOR_MATRIX === '1' ? ['ipv6', 'ipv4'] : ['ipv6']
  const bottom = records.filter(r => states.includes(r.state) && r.footerLink)
  for (const family of families) {
    for (const [width, height] of viewports) {
      for (const state of states) {
        for (const edge of ['origin', 'right'])
          assert.ok(bottom.some(r => r.family === family && r.state === state && r.edge === edge && r.viewport.width === width && r.viewport.height === height), `missing ${family}/${state}/${edge} ${width}x${height}`)
      }
    }
  }
  for (const record of bottom) {
    const { viewport, footerLink, lastRow, lastColumn, card } = record
    assert.deepEqual(record.errors, [])
    assert.equal(footerLink.text, 'Komari Lite', 'keep the original branding anchor')
    assert.ok(viewport.scrollWidth <= viewport.clientWidth, 'no document horizontal overflow')
    assert.equal(footerLink.hits.length, 5)
    for (const point of footerLink.hits)
      assert.equal(point.hit, true, `footer link blocked ${viewport.width}/${record.state}/${record.edge} at ${point.x},${point.y}: ${point.visitorButton || point.tag}`)
    assert.ok(contains({ left: 0, top: 0, right: viewport.width, bottom: viewport.height }, footerLink.box), 'branding stays visible at page end')
    assert.ok(lastRow, 'real final list row exists')
    assert.ok(lastRow.top >= record.header.bottom, 'the final node row must not be pushed under the fixed header')
    for (const point of record.footerBrand.hits)
      assert.equal(point.hit, true, `full Powered by branding blocked ${viewport.width}/${record.state}`)
    if (card) {
      assert.equal(overlaps(record.footerBrand.box, card), false, 'expanded visitor must clear all footer text, not only its link')
      assert.equal(overlaps(footerLink.box, card), false, 'expanded card must also clear the footer')
      assert.equal(overlaps(lastRow, card), false, 'last list row must not be under the visitor card')
    }
    if (record.edge === 'right') {
      assert.ok(lastColumn)
      for (const point of lastColumn.hits)
        assert.equal(point.hit, true, `last-column pointer blocked ${viewport.width}/${record.state}`)
    }
    const expanded = record.state === 'expanded'
    assert.equal(record.expanded, expanded)
    assert.equal(record.restore, record.state === 'hidden')
    if (process.env.QA_VISITOR_MATRIX === '1') {
      assert.equal(record.wrap.bottom, viewport.height - 10, 'keep the original fixed bottom-2.5 position')
      assert.equal(record.nestedInteractions, false, 'native controls may not nest interactions')
    }
    if (record.state === 'hidden') {
      assert.deepEqual(record.rows, [])
      assert.equal(record.active.label, '显示访客信息', 'focus follows hide')
    }
    else {
      const ip = record.rows.find(r => r.text === (expanded ? record.ip : record.family === 'ipv4' ? '198.51.***.42' : '2001:0db8:0000:0000:*'))
      assert.ok(ip, 'retain original IP data and collapsed masking')
      assert.equal(ip.chain[1].display === 'none', !expanded && viewport.width < 768, 'collapsed phone still hides IP')
      assert.equal(record.rows.length, expanded ? 6 : 3, 'country, device, browser, ISP and visit time retained')
      if (record.state === 'restored')
        assert.equal(record.active.label, '展开访客信息', 'restore returns focus to collapsed toggle')
    }
  }
  if (process.env.QA_VISITOR_MATRIX === '1') {
    assert.equal(records.length, 60, 'exact family × viewport × state/edge matrix, including remask and disabled')
    const keys = records.map(r => `${r.family}/${r.viewport.width}/${r.state}/${r.edge}`)
    assert.equal(new Set(keys).size, keys.length, 'no duplicate collection')
    for (const record of records.filter(r => r.state === 'disabled')) {
      assert.equal(record.wrap, null, 'disabled must remove both pill and recovery entry')
      assert.deepEqual(record.rows, [])
      assert.equal(record.footerPaddingBottom, '16px', 'disabled setting leaves no needless reserved space')
    }
    assert.equal(records.filter(r => r.state === 'disabled').length, 6)
    for (const family of families) {
      for (const [width] of viewports) {
        const cell = records.filter(r => r.family === family && r.viewport.width === width)
        const initial = cell.find(r => r.state === 'default')
        const restored = cell.find(r => r.state === 'restored' && r.edge === 'right')
        assert.deepEqual(restored.storage, initial.storage, 'visitor controls never add storage writes')
        const geo = r => r.requests.filter(q => /^https:\/\/(?:api.ip.sb|ipwho.is|api.ipapi.is)/.test(q.url))
        assert.equal(geo(initial).length, 1)
        assert.equal(geo(restored).length, 1, 'controls never add geo lookups')
        for (const edge of ['origin', 'right']) {
          const expanded = cell.find(r => r.state === 'expanded' && r.edge === edge)
          const hidden = cell.find(r => r.state === 'hidden' && r.edge === edge)
          const shown = cell.find(r => r.state === 'restored' && r.edge === edge)
          for (const [before, after] of [[expanded, hidden], [hidden, shown]]) {
            assert.deepEqual(after.storage, before.storage, 'hide/restore must not write configuration or storage')
            // The dashboard keeps its existing status poll alive independently.
            // First-expansion Iconify GETs are recorded before these phases.
            const delta = after.requests.slice(before.requests.length)
            for (const request of delta) {
              assert.equal(request.url, '/api/rpc2', 'hide/restore may not add geo/icon/config requests')
              assert.equal(JSON.parse(request.body).method, 'common:getNodesLatestStatus', 'only the pre-existing dashboard status poll may coincide')
            }
          }
        }
      }
    }
  }
})
