// write-meta-p2.test.js —— P2「写入分管道」的接线级判据（2026-10-27）
//
// 大肥鱼 2026-10-27 要求：接线后必须加一条**元判据** —— `classifyWrite` 对四类拒绝都真的能拒
// （WRITE_NO_KIND / WRITE_TASK_NO_TTL / WRITE_BAD_SOURCE / 冲突），每条一个反例样本，
// 证明「接线了但实际没走那条分支」这种假绿不会再发生。
//
// 另含 P2 的 ②③ 判据（冲突进 pending 且不覆盖 / 无 ttl 的 task 拒写）各 5 例，以及阈值实测样本。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyWrite, CONFLICT_SIMILARITY } from '../lib/memory-store.mjs'
import { similarity, detectConflict, stripSourceRef, tokensOf, CONFLICT_SIMILARITY as WM_SIM } from '../lib/write-meta.mjs'

const SRC = 'dsh://session/test-session#seq=1'
const existsYes = () => true
const existsNo = () => false
// 过渡期固定值：2026-10-27（早于强制日 2026-11-03），且有缺省写入 ⇒ 不硬拒
const TRANSITION = { nowIso: '2026-10-27', defaultedLast7d: 3 }

// ─────────────────────────────────────── 元判据：四类拒绝都必须真能拒

test('P2-元①: 缺 kind 到强制日 ⇒ classifyWrite 真的拒（WRITE_NO_KIND）', () => {
  const v = classifyWrite({ text: '一条事实', source: SRC, exists: existsYes, nowIso: '2026-11-03' })
  assert.equal(v.channel, 'rejected')
  assert.equal(v.code, 'MEMORY_WRITE_NO_KIND')
})

test('P2-元②: kind=task 无 ttl ⇒ 真的拒（WRITE_TASK_NO_TTL），且过渡期也照拒', () => {
  const v = classifyWrite({ text: '临时任务记忆', source: SRC, kind: 'task', ...TRANSITION, exists: existsYes })
  assert.equal(v.channel, 'rejected')
  assert.equal(v.code, 'MEMORY_WRITE_TASK_NO_TTL')
})

test('P2-元③: source 解析不出 ⇒ 真的拒（WRITE_BAD_SOURCE）', () => {
  const v = classifyWrite({ text: '一条事实', source: '随手记的', kind: 'fact', ...TRANSITION, exists: existsYes })
  assert.equal(v.channel, 'rejected')
  assert.equal(v.code, 'MEMORY_WRITE_BAD_SOURCE')
})

test('P2-元④: file 类 source 不存在 ⇒ 真的拒（WRITE_BAD_SOURCE）', () => {
  const v = classifyWrite({ text: '一条事实', source: 'okx/AGENTS.md', kind: 'fact', ...TRANSITION, exists: existsNo })
  assert.equal(v.channel, 'rejected')
  assert.equal(v.code, 'MEMORY_WRITE_BAD_SOURCE')
})

test('P2-元⑤: 冲突 ⇒ 真的落 pending 并点名 conflictWith（不覆盖、不进索引）', () => {
  const oldLine = '- 记忆巩固周期 30 天，超过就蒸馏 [source: a; added: 2026-01-01]'
  const v = classifyWrite({
    text: '记忆巩固周期 7 天，超过就蒸馏',
    source: SRC,
    kind: 'fact',
    ...TRANSITION,
    exists: existsYes,
    existingLines: [oldLine],
  })
  assert.equal(v.channel, 'pending')
  assert.equal(v.conflictWith, oldLine)
  assert.match(v.reason, /不覆盖/)
})

test('P2-元⑥: 四类拒绝的 code 两两不同（防止「都拒了但拒错理由」也算通过）', () => {
  const codes = new Set([
    classifyWrite({ text: 'x', source: SRC, exists: existsYes, nowIso: '2026-11-03' }).code,
    classifyWrite({ text: 'x', source: SRC, kind: 'task', ...TRANSITION, exists: existsYes }).code,
    classifyWrite({ text: 'x', source: '乱写', kind: 'fact', ...TRANSITION, exists: existsYes }).code,
  ])
  assert.equal(codes.size, 3, '三个拒因必须互相区分，实际：' + [...codes].join('/'))
})

// ─────────────────────────────────────── ③ 无 ttl 的 task 拒写（5 例）

const TTL_CASES = [
  { name: '无 ttl', ttl: undefined, ok: false },
  { name: 'ttl 为空串', ttl: '', ok: false },
  { name: 'ttl 乱写', ttl: '随便', ok: false },
  { name: 'ttl 0d', ttl: '0d', ok: false },
  { name: 'ttl 已过期日期', ttl: '2020-01-01', ok: false },
]
for (const c of TTL_CASES) {
  test(`P2-③ task ${c.name} ⇒ 拒写（不许进索引）`, () => {
    const v = classifyWrite({ text: '临时任务记忆', source: SRC, kind: 'task', ttl: c.ttl, ...TRANSITION, exists: existsYes })
    assert.equal(v.channel, 'rejected')
    assert.equal(v.code, 'MEMORY_WRITE_TASK_NO_TTL')
  })
}

test('P2-③b task 带合法 ttl ⇒ 放行且给出到期时刻', () => {
  const v = classifyWrite({ text: '临时任务记忆', source: SRC, kind: 'task', ttl: '2d', ...TRANSITION, exists: existsYes })
  assert.equal(v.channel, 'index')
  assert.equal(v.kind, 'task')
  assert.ok(v.ttlUntil && Date.parse(v.ttlUntil) > Date.now())
})

// ─────────────────────────────────────── ② 冲突进 pending 且原条目不变（5 例）

const CONFLICT_CASES = [
  { name: '数字冲突（周期）', old: '- 记忆巩固周期 30 天，超过就蒸馏', nw: '记忆巩固周期 7 天，超过就蒸馏' },
  { name: '数字冲突（端口）', old: '- 面板监听端口 3080', nw: '面板监听端口 8080' },
  { name: '否定词冲突（保留/不再保留）', old: '- 记忆归档默认保留 90 天', nw: '记忆归档不再保留 90 天' },
  { name: '数字冲突（阈值）', old: '- 相似度阈值取 0.5 判定同主题', nw: '相似度阈值取 0.9 判定同主题' },
  { name: '否定词冲突（允许/不允许）', old: '- 允许第三方插件写入记忆', nw: '不允许第三方插件写入记忆' },
]
for (const c of CONFLICT_CASES) {
  test(`P2-② ${c.name} ⇒ pending + conflictWith，且不覆盖原条目`, () => {
    const v = classifyWrite({
      text: c.nw,
      source: SRC,
      kind: 'fact',
      ...TRANSITION,
      exists: existsYes,
      existingLines: [c.old],
    })
    assert.equal(v.channel, 'pending', `应落 pending，实际 ${v.channel}`)
    assert.equal(v.conflictWith, c.old, '必须点名冲突的是哪一条')
    assert.match(v.reason, /不覆盖/)
  })
}

test('P2-②b 同主题补充（无矛盾信号）不标 conflictWith（是否挂 pending 取决于重合度）', () => {
  const old = '- 记忆巩固周期 30 天，超过就蒸馏'
  const v = classifyWrite({
    text: '记忆巩固跑在夜间 02:00，周期 30 天',
    source: SRC,
    kind: 'fact',
    ...TRANSITION,
    exists: existsYes,
    existingLines: [old],
  })
  assert.ok(['pending', 'index'].includes(v.channel), `实际 ${v.channel}`)
  assert.equal(v.conflictWith, undefined, '补充不该标 conflictWith')
})

// ─────────────────────────────────────── 阈值实测样本（不许随手调）

test('P2-阈值样本: 带尾注 0.385（< 0.4 阈值，会被漏判）/ 剥尾注 0.455（≥ 阈值）—— 调阈值必须重跑这条', () => {
  const old = '- 记忆巩固周期 30 天，超过就蒸馏（[source: a.md]）'
  const nw = '- 记忆巩固周期 7 天'
  // similarity() 内部会剥尾注，所以「带尾注」的值要手动算一遍（否则这条断言测的是同一个数，恒真）
  const A = tokensOf(old)
  const B = tokensOf(nw)
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  const raw = inter / (A.size + B.size - inter)
  const stripped = similarity(old, nw)
  assert.ok(Math.abs(raw - 0.385) < 0.01, `带尾注应约 0.385，实测 ${raw.toFixed(3)}`)
  assert.ok(Math.abs(stripped - 0.455) < 0.01, `剥尾注应约 0.455，实测 ${stripped.toFixed(3)}`)
  assert.ok(raw < WM_SIM, `带尾注时低于阈值（这正是当初漏判的原因），实测 ${raw.toFixed(3)} < ${WM_SIM}`)
  assert.ok(stripped >= WM_SIM, `剥尾注后必须过线，实测 ${stripped.toFixed(3)} ≥ ${WM_SIM}`)
  assert.ok(WM_SIM <= CONFLICT_SIMILARITY + 1e-9, 'write-meta 与 memory-store 的主阈值必须一致')
})

test('P2-阈值样本: 否定词对（启用/禁止）相似度 0.43 —— 低于 0.4 的主阈值也要能被 NEGATION 判据抓到', () => {
  const d = detectConflict('- 启用自动归档', '- 禁止自动归档')
  assert.ok(d.sim < 0.6, `否定词对相似度应偏低，实测 ${d.sim.toFixed(3)}`)
  assert.equal(d.conflict, true, '否定词只有一方有 ⇒ 必须判冲突')
})
