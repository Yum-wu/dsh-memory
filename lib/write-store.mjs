// dsh-memory 写入层:写锁 + 原子落盘 + pending 生命周期。
//
// 与 memory-store.mjs 的分工:
//   memory-store.mjs  **纯函数** —— 分级、扫描、格式化、相似度,不碰磁盘,可穷举测试
//   write-store.mjs   **IO** —— 锁、临时文件、rename、pending 目录
//
// ⚠ 本文件仍然**不碰 ctx**(硬规则 2),所以 `node --test` 能直接跑。

import fs from 'node:fs'
import path from 'node:path'

import {
  MEMORY_CODES,
  MemoryError,
  NO_RESTRICTED,
  PENDING_DIR,
  REJECTED_FILE,
  RESTRICTED_FILE,
  REVIEW_DIR,
  REVIEW_STATE_FILE,
  appendEntryToIndex,
  collectDocuments,
  entryHash,
  parseRestrictedRules,
  // 2026-10-27：两个阈值语义分开 —— DUP=「像到可视为同主题重复」(0.6)，CONFLICT=「内容矛盾」(0.4)
  DUP_SIMILARITY,
  CONFLICT_SIMILARITY,
  normalizeEntry,
  similarity,
} from './memory-store.mjs'
// 2026-10-27 大肥鱼：晋升路径也必须跑 findConflict —— 否则「熬过 7 天就自动放行」是冲突的后门
import { findConflict } from './write-meta.mjs'

/** 拿锁的等待上限。写操作很短,超过这个数说明有别的进程卡住了。 */
export const DEFAULT_LOCK_TIMEOUT_MS = 3000
/** 锁文件超过这个年龄即视为**陈旧**(持锁进程已死)并回收。 */
export const DEFAULT_LOCK_STALE_MS = 30_000

const LOCK_FILE = '.write.lock'

/** 同步睡眠。写路径全是同步 IO,引异步只为等锁不值得。 */
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 环境不支持 SharedArrayBuffer 时退化成忙等 —— 宁可烧 CPU,也不能静默跳过等待
    const until = Date.now() + ms
    while (Date.now() < until) { /* busy wait */ }
  }
}

/**
 * 独占写锁。
 *
 * ⚠ **为什么需要它**(不是防御性编程,是实测教训):
 * Graphiti 实测 8 线程各 150 次 set/get **丢 1043/1200** —— 并发写会丢更新。
 * 现在 P2 一开写就会有并发(工具调用可能并行),而记忆是**只追加**的,
 * 丢一条就是永久丢一条。
 *
 * 实现:`openSync(lock,'wx')` 独占创建;拿不到就退避重试;
 * 锁文件 mtime 超过 `staleMs` 视为陈旧并回收(持锁进程崩了不会永久卡死)。
 */
export function withWriteLock(root, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS
  const lock = path.join(root, LOCK_FILE)
  const deadline = Date.now() + timeoutMs
  let fd = null

  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx')
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let st = null
      try { st = fs.statSync(lock) } catch { continue } // 锁刚好被释放 ⇒ 立刻重试
      if (Date.now() - st.mtimeMs > staleMs) {
        try { fs.unlinkSync(lock) } catch { /* 别人抢先回收了,下一轮重试即可 */ }
        continue
      }
      if (Date.now() > deadline) {
        // ⚠ 参数序是 (message, code) —— 写反了 code 会变成整句中文,调用方分派全部失效。
        throw new MemoryError(
          `拿不到写锁 ${lock}(等 ${timeoutMs}ms 超时;若确认无进程在写,删掉该文件即可)`,
          MEMORY_CODES.WRITE_LOCKED
        )
      }
      sleepMs(5)
    }
  }

  try {
    return fn()
  } finally {
    try { fs.closeSync(fd) } catch { /* 已关 */ }
    try { fs.unlinkSync(lock) } catch { /* 已被回收 */ }
  }
}

/**
 * 原子落盘:先写同目录临时文件,再 `rename` 覆盖。
 * ⚠ 必须**同目录** —— 跨卷 rename 会退化成 copy+delete,不再原子。
 */
export function atomicWrite(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = path.join(
    path.dirname(target),
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  )
  fs.writeFileSync(tmp, content, 'utf8')
  try {
    fs.renameSync(tmp, target)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* 尽力清理 */ }
    throw e
  }
}

/** 读抑制记录。文件缺失/损坏一律当空表 —— 记忆坏了不能连累写入。 */
export function readRejected(root) {
  try {
    const raw = fs.readFileSync(path.join(root, REJECTED_FILE), 'utf8')
    const obj = JSON.parse(raw)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}

/** 记一条抑制记录(哈希 → 日期)。⚠ 只存哈希,**不存原文**。 */
export function addRejected(root, hash, date) {
  const table = readRejected(root)
  if (table[hash]) return table
  table[hash] = date
  atomicWrite(path.join(root, REJECTED_FILE), JSON.stringify(table, null, 2) + '\n')
  return table
}

/**
 * 落一条待确认条目。
 * ⚠ 调用方必须已经过了 `classifyWrite` 且结论是 `pending` —— 本函数不做分级。
 */
export function writePending(root, { entry, reason, date }) {
  const rel = `${PENDING_DIR}/${date}-${entryHash(entry)}.md`
  const body = [
    '<!-- pending:自动抽取的候选记忆,**未经确认不进常驻段、不进检索语料** -->',
    `<!-- 落 pending 的原因:${reason} -->`,
    '<!-- 确认:人工并入 MEMORY.md(或合适的主题文件)后删除本文件 -->',
    '<!-- 不采纳:调 memory_reject,它会留抑制记录防同一条被反复抽取 -->',
    '',
    entry,
    '',
  ].join('\n')
  atomicWrite(path.join(root, rel), body)
  return { rel, bytes: Buffer.byteLength(body, 'utf8') }
}

/** 列出待确认条目(只列 `.md`)。 */
export function listPending(root) {
  const dir = path.join(root, PENDING_DIR)
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  return names
    .filter((n) => n.toLowerCase().endsWith('.md'))
    .sort()
    .map((n) => {
      const rel = `${PENDING_DIR}/${n}`
      let text = ''
      try { text = fs.readFileSync(path.join(dir, n), 'utf8') } catch { /* 读不到就当空 */ }
      return { rel, bytes: Buffer.byteLength(text, 'utf8'), text }
    })
}

/**
 * 把一条 pending 条目提升进常驻索引。
 *
 * ⚠ 提升 = 写 `MEMORY.md` + **删掉 pending 文件**,两步都要在锁内。
 * 顺序不能反:先删后写,写失败就永久丢了内容。
 */
export function promotePending(root, rel, opts = {}) {
  const date = opts.date ?? new Date().toISOString().slice(0, 10)
  const abs = path.join(root, rel)
  let raw
  try {
    raw = fs.readFileSync(abs, 'utf8')
  } catch {
    throw new MemoryError(`待确认条目不存在:${rel}`, MEMORY_CODES.WRITE_NOT_FOUND)
  }
  // 取出正文里的条目行(第一个非注释、非空行)
  const line = raw.split(/\r?\n/).find((l) => l.trim() !== '' && !l.trim().startsWith('<!--'))
  if (!line) {
    throw new MemoryError(`待确认条目里没有内容:${rel}`, MEMORY_CODES.WRITE_EMPTY)
  }
  const entryLine = line.startsWith('- ') ? line.trim() : `- ${line.trim()}`

  return withWriteLock(root, () => {
    const indexFile = path.join(root, 'MEMORY.md')
    const before = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : ''
    atomicWrite(indexFile, appendEntryToIndex(before, entryLine))
    fs.unlinkSync(abs)
    return { entryLine, removed: rel, date }
  })
}

/** 拒绝一条 pending 条目:删文件 + 记抑制记录(哈希)。 */
export function rejectPending(root, rel, opts = {}) {
  const date = opts.date ?? new Date().toISOString().slice(0, 10)
  const abs = path.join(root, rel)
  let raw
  try {
    raw = fs.readFileSync(abs, 'utf8')
  } catch {
    throw new MemoryError(`待确认条目不存在:${rel}`, MEMORY_CODES.WRITE_NOT_FOUND)
  }
  const line = raw.split(/\r?\n/).find((l) => l.trim() !== '' && !l.trim().startsWith('<!--')) ?? ''
  const hash = entryHash(line)

  return withWriteLock(root, () => {
    fs.unlinkSync(abs)
    addRejected(root, hash, date)
    return { hash, removed: rel, date }
  })
}

// ────────────────────────────────────── pending 自动晋升（2026-10-26 Round 339）
//
// 用户要求（「记忆全部补齐」派生）：候选落盘满 7 天且期间**无冲突**即自动晋升，
// 有冲突继续等人工。此前 100% 人工 ⇒ pending 只进不出。
//
// 「无冲突」= 三条同时成立（每条都可判定）：
//   ① 没有被用户反驳过（哈希不在 `.rejected.json` 里）
//   ② 与记忆仓里已有条目**不相似**（similarity < CONFLICT_SIMILARITY）—— 相似就可能是
//      「同主题替代」，那是要人裁决的替换，不许机器替人决定
//   ③ 没有被**更晚的**另一条 pending 相似地替代
export const AUTO_PROMOTE_MIN_AGE_DAYS = 7

/** 纯函数：从 pending 文件文本解析出 `{ rel, date, hash, entry, reason }`；格式不符返回 null。 */
export function parsePendingDoc(rel, text) {
  const name = String(rel ?? '').split(/[\\/]/).pop() ?? ''
  const m = name.match(/^(\d{4}-\d{2}-\d{2})-([0-9a-f]{6,})\.md$/i)
  if (!m) return null
  const lines = String(text ?? '').split(/\r?\n/)
  const reasonLine = lines.find((l) => l.includes('落 pending 的原因')) ?? ''
  const reason = (reasonLine.match(/原因[:：]\s*(.*?)\s*-->/) ?? [])[1] ?? ''
  const entry = lines.find((l) => l.trim() !== '' && !l.trim().startsWith('<!--'))
  if (!entry) return null
  return { rel: String(rel), date: m[1], hash: m[2].toLowerCase(), entry: entry.trim(), reason }
}

/**
 * 纯函数：挑出「可以自动晋升」的条目。
 * @param {Array<{rel,date,hash,entry,reason}>} items
 * @param {{nowMs?:number,minAgeDays?:number,rejected?:object,existingNorms?:string[],threshold?:number}} opts
 */
export function selectAutoPromotable(items, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now()
  const minAgeDays = opts.minAgeDays ?? AUTO_PROMOTE_MIN_AGE_DAYS
  const rejected = opts.rejected ?? {}
  const existingNorms = Array.isArray(opts.existingNorms) ? opts.existingNorms : []
  const existingLines = Array.isArray(opts.existingLines) ? opts.existingLines : []
  // 「像到可视为同主题替代」用 DUP_SIMILARITY（0.6）；「内容矛盾」用 findConflict（0.4 + 数字/否定词）。
  const threshold = opts.threshold ?? DUP_SIMILARITY
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const dayMs = 24 * 60 * 60 * 1000
  const promote = []
  const skip = []
  for (const it of list) {
    const t = Date.parse(it.date + 'T00:00:00Z')
    if (!Number.isFinite(t)) { skip.push({ rel: it.rel, why: '日期不可解析' }); continue }
    const ageDays = Math.floor((nowMs - t) / dayMs)
    if (ageDays < minAgeDays) { skip.push({ rel: it.rel, why: `未满 ${minAgeDays} 天（${ageDays} 天）` }); continue }
    if (rejected && rejected[it.hash]) { skip.push({ rel: it.rel, why: '被用户反驳过（抑制记录命中）' }); continue }
    // 2026-10-27（大肥鱼）：**先跑矛盾检测**，再做相似度判断。
    //   原实现只比相似度（0.6），一条「0.45 相似 + 内容矛盾」的候选既不算重复也不算冲突 ⇒ 熬过 7 天自动晋升，
    //   把 P2-③ 的冲突闸门从后门放掉。现在矛盾一律 skip，`why` 点名冲突到哪一条。
    const cf = findConflict(it.entry, existingLines)
    if (cf.conflict) {
      skip.push({ rel: it.rel, why: `与已有条目冲突（${cf.why}），需人工裁决：${String(cf.with || '').slice(0, 60)}` })
      continue
    }
    const norm = normalizeEntry(it.entry)
    if (existingNorms.some((e) => similarity(norm, e) >= threshold)) {
      skip.push({ rel: it.rel, why: `与已有条目相似度 ≥ ${threshold}（同主题替代，需人工裁决）` }); continue
    }
    const newerDup = list.some((o) => o !== it && o.date > it.date && similarity(norm, normalizeEntry(o.entry)) >= threshold)
    if (newerDup) { skip.push({ rel: it.rel, why: '被更晚的候选替代' }); continue }
    promote.push(it)
  }
  return { promote, skip }
}

/** 记忆仓里已有条目（`- ` 行）的归一化文本，供冲突判定用。 */
function existingEntryNorms(root) {
  const out = []
  let names = []
  try { names = fs.readdirSync(root) } catch { return out }
  for (const n of names) {
    if (!n.toLowerCase().endsWith('.md')) continue
    let text = ''
    try { text = fs.readFileSync(path.join(root, n), 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) if (line.startsWith('- ')) out.push(normalizeEntry(line))
  }
  return out
}

/** 记忆仓里已有条目（`- ` 行，递归、跳过 pending/review，与写入路径 `memory_write` 同口径）的**原文**，
 *  供 findConflict 判定矛盾。与 `existingEntryNorms`（归一化、仅根级）分开：findConflict 要吃原文行。 */
function existingEntryLines(root) {
  const out = []
  for (const d of collectDocuments(root)) {
    for (const line of d.text.split(/\r?\n/)) if (line.trim().startsWith('- ')) out.push(line)
  }
  return out
}

/**
 * IO 编排：列出 pending → 纯函数挑选 → 逐条 promotePending。
 * @returns {{promoted:Array,skipped:Array,dryRun:boolean}}
 */
export function autoPromotePending(root, opts = {}) {
  const dryRun = opts.dryRun === true
  const items = listPending(root).map((p) => parsePendingDoc(p.rel, p.text)).filter(Boolean)
  const rejected = readRejected(root)
  const { promote, skip } = selectAutoPromotable(items, {
    nowMs: opts.nowMs,
    minAgeDays: opts.minAgeDays,
    rejected,
    existingNorms: existingEntryNorms(root),
    // 2026-10-27：必须喂原文行，否则 selectAutoPromotable 里的 findConflict 拿到空数组 ⇒
    //   [0.4,0.6) 区间的矛盾条目（替代门 0.6 抓不到）被当成「无冲突」熬过 7 天自动晋升。这是 P2-③ 冲突闸门的后门。
    existingLines: existingEntryLines(root),
    threshold: opts.threshold,
  })
  const promoted = []
  if (!dryRun) {
    for (const it of promote) {
      const r = promotePending(root, it.rel, {})
      promoted.push({ rel: it.rel, entryLine: r.entryLine })
    }
  }
  return {
    promoted: dryRun ? promote.map((p) => ({ rel: p.rel, entryLine: p.entry, dryRun: true })) : promoted,
    skipped: skip,
    dryRun,
  }
}

// ────────────────────────────────────── 定期自审(阶段 C)
//
// ⚠ 本段**绝不写记忆文件** —— 只写 `review/` 与 `.last-review.json`。
// 删除是用户看过报告后的显式路径白名单操作(决策 D2)。

/** 读自审状态。文件缺失/损坏一律当「从未自审」—— 宁可多提醒一次,不可静默不提醒。 */
export function readLastReview(root) {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(root, REVIEW_STATE_FILE), 'utf8'))
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.lastReview === 'string') {
      return { lastReview: obj.lastReview, count: Number(obj.count) || 0 }
    }
    return null
  } catch {
    return null
  }
}

/** 写自审状态。⚠ 数据文件,**不带 BOM**(本机 BOM 规则)。 */
export function writeLastReview(root, { date, count }) {
  atomicWrite(path.join(root, REVIEW_STATE_FILE), JSON.stringify({ lastReview: date, count }, null, 2) + '\n')
  return { lastReview: date, count }
}

/**
 * 落报告。⚠ 报告是**关于记忆的元数据**,不是记忆内容 ——
 * 它进 `SEARCH_SKIP_DIRS`(检索跳过)但**不在** `SKIP_DIRS`(路径限定),所以人读得到。
 */
export function writeReviewReport(root, markdown, opts = {}) {
  const date = opts.date ?? new Date().toISOString().slice(0, 10)
  const rel = `${REVIEW_DIR}/report-${date}.md`
  atomicWrite(path.join(root, rel), markdown)
  return { rel, bytes: Buffer.byteLength(markdown, 'utf8') }
}

/** 列出已有报告(新→旧)。 */
export function listReviewReports(root) {
  const dir = path.join(root, REVIEW_DIR)
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  return names.filter((n) => /^report-\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort().reverse()
}

/**
 * 读受限规则(`<root>/.restricted.json`)。
 *
 * ⚠ **公开源码里一个具体前缀都不含** —— 规则由记忆仓自己声明(硬规则 8)。
 * ⚠ **缺文件 / 坏 JSON / 形状不对 ⇒ 空规则**,不抛错:
 *   记忆仓坏了不能连累写入路径(与 `readRejected` 同一条纪律)。
 * ⚠ 每次调用都读盘(不缓存)—— 用户改配置后**下次工具调用即生效**,不必重启 DSH。
 */
export function readRestricted(root) {
  let raw
  try { raw = fs.readFileSync(path.join(root, RESTRICTED_FILE), 'utf8') } catch { return NO_RESTRICTED }
  try { return parseRestrictedRules(JSON.parse(raw)) } catch { return NO_RESTRICTED }
}
