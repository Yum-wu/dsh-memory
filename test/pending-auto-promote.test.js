// test/pending-auto-promote.test.js —— pending 7 天无冲突自动晋升（2026-10-26 Round 339）
//
// 判据（用户要求）：造三条 —— 满 7 天无冲突 / 满 7 天有冲突 / 不满 7 天，
// 断言**只有第一条**被晋升；并验证 --dry-run 只报告不写盘。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  AUTO_PROMOTE_MIN_AGE_DAYS,
  autoPromotePending,
  listPending,
  parsePendingDoc,
  selectAutoPromotable,
  writePending,
} from '../lib/write-store.mjs'

import {
  CONFLICT_SIMILARITY,
  DUP_SIMILARITY,
  normalizeEntry,
  similarity,
} from '../lib/memory-store.mjs'

import { findConflict } from '../lib/write-meta.mjs'

// 2026-10-26 Round 338 起：临时目录必须回收（%TEMP% 曾积 544 个残留）
const __TMP_DIRS = []
after(() => {
  for (const d of __TMP_DIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* 清理失败不该掩盖结论 */ }
  }
})

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-10-26T12:00:00Z')
const day = (back) => new Date(NOW - back * DAY).toISOString().slice(0, 10)

function freshRoot(indexLines = ['- 既有条目：影子盘引擎 v1-ml 的权益口径见 [[量化]] [source: test]']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-test-'))
  __TMP_DIRS.push(root)
  fs.writeFileSync(path.join(root, 'MEMORY.md'), indexLines.join('\n') + '\n', 'utf8')
  return root
}

test('三条 fixture：只有「满 7 天 + 无冲突」那条被晋升', () => {
  const root = freshRoot()

  // ① 满 7 天、无冲突 ⇒ 应晋升
  writePending(root, { entry: '- 事实甲：端口 18766 是 HyMemory 服务 [source: test]', reason: '人工未确认', date: day(8) })
  // ② 满 7 天、但与 MEMORY.md 已有条目高度重合 ⇒ 有冲突，不许晋升
  writePending(root, { entry: '- 既有条目：影子盘引擎 v1-ml 的权益口径见 [[量化]] [source: test]', reason: '与既有条目高度重合(92%),需人工裁决', date: day(9) })
  // ③ 不满 7 天 ⇒ 不许晋升
  writePending(root, { entry: '- 事实丙：刚落的候选，命令是 node tools/rounds.py --status [source: test]', reason: '缺 source 之外的其他理由', date: day(2) })

  const before = listPending(root).map((p) => p.rel)
  assert.equal(before.length, 3, 'fixture 必须真的落了三份 pending')

  const res = autoPromotePending(root, { nowMs: NOW })

  assert.equal(res.promoted.length, 1, `只允许晋升 1 条，实际：${JSON.stringify(res.promoted)}`)
  assert.match(res.promoted[0].entryLine, /端口 18766/, '被晋升的必须是「满 7 天无冲突」那条')
  assert.equal(res.skipped.length, 2, `其余两条必须被跳过：${JSON.stringify(res.skipped)}`)
  assert.ok(res.skipped.some((s) => /未满 7 天/.test(s.why)), '不满 7 天的那条理由必须是「未满 7 天」')
  assert.ok(res.skipped.some((s) => /相似度|替代|反驳/.test(s.why)), '冲突那条必须给出冲突理由')

  // 晋升后：MEMORY.md 里出现该条目；pending 目录只剩两条
  const index = fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8')
  assert.match(index, /端口 18766/, 'MEMORY.md 必须真的写入被晋升条目')
  assert.equal(listPending(root).length, 2, 'pending 里应只剩未晋升的两条')
})

test('被用户反驳过的候选（抑制记录命中）即使满 7 天也不晋升', () => {
  const root = freshRoot()
  writePending(root, { entry: '- 事实丁：这条被用户反驳过 [source: test]', reason: '人工未确认', date: day(10) })
  const doc = parsePendingDoc(listPending(root)[0].rel, listPending(root)[0].text)
  fs.writeFileSync(path.join(root, '.rejected.json'), JSON.stringify({ [doc.hash]: day(9) }, null, 2), 'utf8')

  const res = autoPromotePending(root, { nowMs: NOW })
  assert.equal(res.promoted.length, 0, '被反驳过的一律不晋升')
  assert.match(res.skipped[0].why, /反驳/, '理由必须点名「被用户反驳过」')
})

test('--dry-run：只报告不写盘（MEMORY.md 与 pending 都不变）', () => {
  const root = freshRoot()
  writePending(root, { entry: '- 事实戊：dry-run 验证条目 [source: test]', reason: '人工未确认', date: day(8) })
  const indexBefore = fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8')
  const pendingBefore = listPending(root).map((p) => p.rel)

  const res = autoPromotePending(root, { nowMs: NOW, dryRun: true })
  assert.equal(res.dryRun, true)
  assert.equal(res.promoted.length, 1, 'dry-run 也要报出「会晋升哪条」')
  assert.equal(fs.readFileSync(path.join(root, 'MEMORY.md'), 'utf8'), indexBefore, 'dry-run 不许改 MEMORY.md')
  assert.deepEqual(listPending(root).map((p) => p.rel), pendingBefore, 'dry-run 不许删 pending 文件')
})

test('纯函数边界：日期不可解析 / 阈值可调 / 更晚候选替代', () => {
  assert.equal(AUTO_PROMOTE_MIN_AGE_DAYS, 7, '默认 7 天，这是用户定的口径')
  const bad = selectAutoPromotable([{ rel: 'pending/x.md', date: '不是日期', hash: 'a1', entry: '- x [source: t]' }], { nowMs: NOW })
  assert.equal(bad.promote.length, 0)
  assert.match(bad.skip[0].why, /日期不可解析/)

  const older = { rel: 'pending/2026-10-01-aaaaaa.md', date: '2026-10-01', hash: 'aaaaaa', entry: '- 同一件事：端口 18766 的服务 [source: t]' }
  const newer = { rel: 'pending/2026-10-10-bbbbbb.md', date: '2026-10-10', hash: 'bbbbbb', entry: '- 同一件事：端口 18766 的服务 [source: t]' }
  const r = selectAutoPromotable([older, newer], { nowMs: NOW })
  assert.deepEqual(r.promote.map((x) => x.hash), ['bbbbbb'], '同主题两条只许晋升更晚的那条')
  assert.match(r.skip[0].why, /更晚的候选替代/)
})

// ── 2026-10-27 反例：晋升路径也必须跑 findConflict（P2-③ 冲突闸门），不能只靠替代门(0.6)。 ──
// 漏洞：一条「相似度 0.4~0.6 + 内容矛盾」的候选，替代门 0.6 抓不到；若 findConflict 拿不到既有条目原文，
// 矛盾也被放过 ⇒ 熬过 7 天自动晋升。下面两条用例让同一对既有条目各走一边：
//   冲突对（启用/禁止）  ：findConflict 判矛盾 ⇒ 不许晋升、保持 pending、标记冲突
//   补充对（+每周一执行） ：无矛盾信号 ⇒ 正常晋升
const EXISTING_AUTO = '- 启用自动归档 [source: test]'

test('矛盾条目（相似度 0.4~0.6 窗口，替代门抓不到）不许自动晋升，保持 pending + 标记冲突', () => {
  const root = freshRoot([EXISTING_AUTO])
  writePending(root, { entry: '- 禁止自动归档 [source: test]', reason: '人工未确认', date: day(9) })

  // 先证明它正好是漏洞形状：替代门(DUP 0.6，memory-store 相似度)抓不到它，
  // 只有 findConflict（write-meta 0.4 + 否定词信号）能判出矛盾 ⇒ 晋升闸门必须真的喂到既有条目。
  const sim = similarity(normalizeEntry(EXISTING_AUTO), normalizeEntry('- 禁止自动归档 [source: test]'))
  assert.ok(sim < DUP_SIMILARITY, `替代门(0.6)不该抓它，实际 sim=${sim}（否则不是「只有 findConflict 能拦」）`)
  const cf = findConflict('- 禁止自动归档 [source: test]', [EXISTING_AUTO])
  assert.equal(cf.conflict, true, `矛盾必须被 findConflict 判出，实际：${JSON.stringify(cf)}`)

  const res = autoPromotePending(root, { nowMs: NOW })
  assert.equal(res.promoted.length, 0, `矛盾条目不许自动晋升，实际：${JSON.stringify(res.promoted)}`)
  assert.equal(listPending(root).length, 1, '矛盾条目必须保持 pending（不被晋升删除）')
  assert.ok(res.skipped.some((s) => /冲突/.test(s.why)), `跳过理由必须点名冲突：${JSON.stringify(res.skipped)}`)
})

test('纯补充条目（相似但不矛盾，同窗口）正常自动晋升', () => {
  const root = freshRoot([EXISTING_AUTO])
  writePending(root, { entry: '- 启用自动归档，每周一执行 [source: test]', reason: '人工未确认', date: day(8) })

  const sim = similarity(normalizeEntry(EXISTING_AUTO), normalizeEntry('- 启用自动归档，每周一执行 [source: test]'))
  assert.ok(
    sim >= CONFLICT_SIMILARITY && sim < DUP_SIMILARITY,
    `补充对相似度应在 [0.4,0.6) 窗口，实际 ${sim}`,
  )

  const res = autoPromotePending(root, { nowMs: NOW })
  assert.equal(res.promoted.length, 1, `纯补充条目应正常晋升，实际：${JSON.stringify(res.skipped)}`)
  assert.match(res.promoted[0].entryLine, /每周一/, '被晋升的必须是补充那条（无矛盾信号）')
})
