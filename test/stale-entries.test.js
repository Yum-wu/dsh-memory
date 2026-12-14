// test/stale-entries.test.js —— 墓碑过滤（superseded_by / valid_until）自检（2026-10-26 Round 334）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stripStaleEntries, collectDocuments, searchDetailed } from '../lib/memory-store.mjs'

const NOW = Date.parse('2026-10-26T10:00:00Z')

test('valid_until 昨天 ⇒ 失效；今天 ⇒ 仍有效（当天算有效）', () => {
  const text = ['- A valid_until: 2026-10-25', '- B valid_until: 2026-10-26', '- C valid_until: 2026-10-27'].join('\n')
  const r = stripStaleEntries(text, NOW)
  assert.equal(r.removed, 1)
  assert.ok(!r.text.includes('- A'))
  assert.ok(r.text.includes('- B'), '过期日当天必须仍有效')
  assert.ok(r.text.includes('- C'))
})

test('superseded_by ⇒ 失效；正文段落里出现该字样不受影响', () => {
  const text = ['- A superseded_by: b.md', '- B 正常', '段落里提到 superseded_by: x 不算条目'].join('\n')
  const r = stripStaleEntries(text, NOW)
  assert.equal(r.removed, 1)
  assert.ok(!r.text.includes('- A'))
  assert.ok(r.text.includes('- B'))
  assert.ok(r.text.includes('段落里提到'), '非条目行不许被削')
})

test('无失效条目时原样返回（removed=0，且文本一字不改）', () => {
  const text = '- A\n- B\n正文\n'
  const r = stripStaleEntries(text, NOW)
  assert.equal(r.removed, 0)
  assert.equal(r.text, text)
})

test('空文本安全，不抛异常', () => {
  assert.deepEqual(stripStaleEntries('', NOW), { text: '', removed: 0 })
  assert.deepEqual(stripStaleEntries(null, NOW), { text: '', removed: 0 })
})

test('collectDocuments 默认剥失效条目，includeStale:true 取回；片段层面同样成立', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-doc-'))
  fs.writeFileSync(path.join(root, 'a.md'), [
    '- 鸽子薄荷 ZZ-STALE-EXPIRED [source: t; valid_until: 2026-10-25]',
    '- 鸽子薄荷 ZZ-STALE-SUPERSEDED [source: t; superseded_by: a.md]',
    '- 鸽子薄荷 ZZ-FRESH-ALIVE [source: t]',
  ].join('\n'), 'utf8')
  const def = collectDocuments(root)
  const txt = def.map((d) => d.text).join('\n')
  assert.equal(def.reduce((s, d) => s + (d.staleRemoved || 0), 0), 2)
  assert.ok(!txt.includes('ZZ-STALE-EXPIRED'))
  assert.ok(!txt.includes('ZZ-STALE-SUPERSEDED'))
  assert.ok(txt.includes('ZZ-FRESH-ALIVE'))
  const all = collectDocuments(root, { includeStale: true })
  const txtAll = all.map((d) => d.text).join('\n')
  assert.ok(txtAll.includes('ZZ-STALE-EXPIRED') && txtAll.includes('ZZ-STALE-SUPERSEDED'))
  const snipDef = searchDetailed(def, 'ZZ-STALE-EXPIRED', 5).hits.map((h) => h.snippet || '').join(' ')
  const snipAll = searchDetailed(all, 'ZZ-STALE-EXPIRED', 5).hits.map((h) => h.snippet || '').join(' ')
  assert.ok(!snipDef.includes('ZZ-STALE-EXPIRED'), '默认模式片段里不许出现失效条目')
  assert.ok(snipAll.includes('ZZ-STALE-EXPIRED'), 'includeStale 时必须能取回')
  fs.rmSync(root, { recursive: true, force: true })
})
