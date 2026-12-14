// test/hit-log.test.js —— 命中埋点五条件自检（2026-10-26 Round 329）
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  recordHit,
  entryFor,
  redactQuery,
  monthKey,
  monthFile,
  staleFiles,
  pruneOldFiles,
  DEFAULT_HIT_DIR,
  RETENTION_MONTHS,
} from '../lib/hit-log.mjs'
import { collectDocuments, searchDetailed } from '../lib/memory-store.mjs'

// 2026-10-26 Round 338：临时目录必须回收 —— %TEMP% 里曾积 544 个 dsh-memory-*/hitlog-* 残留
// （mkdtempSync 建完没人删）。统一登记 + after() 清理，判据是「跑完 npm test 新增该类目录数 = 0」。
const __TMP_DIRS = []
after(() => {
  for (const d of __TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* 清理失败不该掩盖测试结论 */ }
  }
})

const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hitlog-'))
  __TMP_DIRS.push(d)
  return d
}

test('条件④：只存哈希 + 前 40 字，绝不存 query 全文', () => {
  const q = '这是一条很长很长的查询，用来验证埋点不会把全文写进日志文件里，后面还有更多内容补充说明确确实实超过四十个字符了'
  const r = redactQuery(q)
  assert.equal(r.q_hash.length, 16)
  assert.ok(r.q_preview.length <= 40, '预览长度必须收口到 40 以内')
  assert.equal(r.q_len, q.length)
  assert.ok(!('q' in r), '不允许出现 q 全文字段')
  assert.ok(!JSON.stringify(r).includes(q), '序列化后也不许含全文')
})

test('条件④：entryFor 字段最小集，hits 是唯一命中口径', () => {
  const e = entryFor({ op: 'search', q: 'abc', hits: ['a.md', 'b.md'], arm: 'lexical', ms: 3, nowMs: 1792958636211 })
  assert.deepEqual(Object.keys(e).sort(), ['arm', 'hits', 'ms', 'op', 'q_hash', 'q_len', 'q_preview', 'ts'].sort())
  assert.deepEqual(e.hits, ['a.md', 'b.md'])
  assert.equal(e.ts, 1792958636211)
  const rd = entryFor({ op: 'read', hits: ['x/y.md'], nowMs: 1 })
  assert.equal(rd.path, 'x/y.md')
  assert.equal(rd.q_hash, undefined)
})

test('月度文件名用 UTC，且 last-hit 合并更新', () => {
  const dir = tmp()
  const nowMs = Date.UTC(2026, 9, 26, 4, 0, 0)
  assert.equal(monthKey(nowMs), '202610')
  assert.ok(recordHit({ dir, op: 'search', q: 'q1', hits: ['a.md'], nowMs }))
  const f = monthFile(dir, nowMs)
  assert.ok(fs.existsSync(f))
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.ok(recordHit({ dir, op: 'read', hits: ['b.md'], nowMs: nowMs + 1000 }))
  const last = JSON.parse(fs.readFileSync(path.join(dir, 'last-hit.json'), 'utf8'))
  assert.equal(last['a.md'], nowMs)
  assert.equal(last['b.md'], nowMs + 1000)
})

test('条件①：日志路径不可写时，recordHit 返回 false 且不抛；检索本身照常返回结果', () => {
  const dir = tmp()
  const blocker = path.join(dir, 'not-a-dir') // 造一个「名字被普通文件占用」的路径当目录
  fs.writeFileSync(blocker, 'x', 'utf8')
  let threw = null
  let ok = true
  try {
    ok = recordHit({ dir: blocker, op: 'search', q: 'q', hits: ['a.md'], nowMs: Date.now() })
  } catch (e) {
    threw = e
  }
  assert.equal(threw, null, '埋点抛异常会污染检索路径 —— 条件是 try/catch 包死')
  assert.equal(ok, false, '写失败必须回 false，不能假装成功')

  // 检索路径本身不受影响：同一份语料照样出结果
  const root = tmp()
  fs.writeFileSync(path.join(root, 'a.md'), '# A\n- 止损被打穿了怎么办 用 ATR\n', 'utf8')
  fs.writeFileSync(path.join(root, 'b.md'), '# B\n- 另一件事\n', 'utf8')
  const docs = collectDocuments(root)
  const { hits } = searchDetailed(docs, '止损被打穿', 5)
  assert.ok(hits.length >= 1, '埋点失败不许影响检索返回')
  assert.equal(hits[0].doc.rel, 'a.md')
})

test('条件⑤：落点默认在仓库外（~/.dsh/logs/memory-hits）', () => {
  assert.ok(DEFAULT_HIT_DIR.includes(path.join('.dsh', 'logs', 'memory-hits')))
  assert.ok(!DEFAULT_HIT_DIR.includes(path.join('.dsh', 'memory')), '不许放记忆仓内')
})

test('轮转边界：13 个月整不删、13 个月零 1 天删、非 hits-YYYYMM 形状一律不删', () => {
  assert.equal(RETENTION_MONTHS, 13)
  const nowMs = Date.UTC(2026, 9, 15) // 2026-10
  const names = [
    'hits-202509.jsonl', // 13 个月前（2025-09）⇒ 边界，保留
    'hits-202508.jsonl', // 再早一个月 ⇒ 删
    'hits-202610.jsonl', // 本月
    'last-hit.json', // 非月文件 ⇒ 永不动
    'notes.jsonl', // 形状不符 ⇒ 永不动
  ]
  assert.deepEqual(staleFiles(names, nowMs), ['hits-202508.jsonl'])
})

test('轮转删除只走显式路径：pruneOldFiles 删旧、留新、留非白名单文件', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, 'hits-202501.jsonl'), '{}\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'hits-202610.jsonl'), '{}\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'x', 'utf8')
  const removed = pruneOldFiles(dir, Date.UTC(2026, 9, 15))
  assert.equal(removed.length, 1)
  assert.ok(removed[0].endsWith('hits-202501.jsonl'))
  assert.ok(fs.existsSync(path.join(dir, 'hits-202610.jsonl')))
  assert.ok(fs.existsSync(path.join(dir, 'keep-me.txt')))
})
