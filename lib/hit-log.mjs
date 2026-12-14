// lib/hit-log.mjs —— 记忆命中埋点（2026-10-26 Round 329）
//
// 为什么需要：`memory_search` / `memory_semantic_search` / `memory_read` 从不落任何命中记录，
//   导致「近 30 天从未被检索命中的主题」无法计算（A 侧 journal.jsonl 只记写、不记读）。
//   L173：没有埋点的指标不要硬造 —— 先补观测，再谈判据。
//
// 铁律（大肥鱼批准时给的五个条件）：
//   ① **埋点抛任何异常都不许影响检索返回值** ⇒ 导出的 `recordHit()` 内部 try/catch 全包，永不抛；
//   ② 开关 `config.hitLog`（默认 true），关掉即**零 IO**；
//   ③ **只 append**，不改任何既有逻辑分支；
//   ④ 字段 = 最小集；**不存 query 全文**，只存 sha256 前 16 位 + 前 40 字；
//   ⑤ 落点在仓库外：`~/.dsh/logs/memory-hits/`（天然不进检索语料）。
//
// 轮转：按月一文件 `hits-YYYYMM.jsonl`；启动时删 13 个月前的文件，
//   **删除必须走显式路径白名单**（逐个绝对路径，不许通配）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_HIT_DIR = path.join(os.homedir(), '.dsh', 'logs', 'memory-hits')
export const RETENTION_MONTHS = 13
export const Q_PREVIEW_MAX = 40
export const Q_HASH_LEN = 16

/** 纯函数：查询 → 可落盘的脱敏形式（不保留全文）。 */
export function redactQuery(q) {
  const s = String(q ?? '')
  const hash = crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, Q_HASH_LEN)
  return { q_hash: hash, q_preview: s.slice(0, Q_PREVIEW_MAX), q_len: s.length }
}

/** 纯函数：一个月文件名的月份键（UTC，避免时区口径漂移）。 */
export function monthKey(nowMs) {
  const d = new Date(Number(nowMs))
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** 纯函数：该月文件绝对路径。 */
export function monthFile(dir, nowMs) {
  return path.join(dir, `hits-${monthKey(nowMs)}.jsonl`)
}

/** 纯函数：条目对象（字段最小集）。hits 是**唯一权威命中口径**。 */
export function entryFor({ op, q, hits, arm, ms, nowMs, filteredStale }) {
  const base = { ts: Number(nowMs), op: String(op || 'search'), arm: arm || 'lexical', ms: Number(ms) || 0 }
  if (op === 'read') return { ...base, path: String((hits && hits[0]) || '') }
  // 2026-10-26 Round 334：本轮被墓碑（superseded_by / valid_until）挡掉的条目数 —— 让过滤可见。
  const fs0 = Number(filteredStale) || 0
  const r = redactQuery(q)
  return { ...base, ...r, ...(fs0 > 0 ? { filteredStale: fs0 } : {}), hits: Array.isArray(hits) ? hits.slice(0, 20).map(String) : [] }
}

/**
 * 纯函数：从文件名列表里挑出**该删**的（早于 RETENTION_MONTHS 个月）。
 * 只认 `hits-YYYYMM.jsonl` 形状；其它文件一律返回不删（白名单原则）。
 */
export function staleFiles(names, nowMs, months = RETENTION_MONTHS) {
  const d = new Date(Number(nowMs))
  const cutoff = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, 1))
  const cutoffKey = `${cutoff.getUTCFullYear()}${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}`
  const out = []
  for (const n of Array.isArray(names) ? names : []) {
    const m = /^hits-(\d{6})\.jsonl$/.exec(n)
    if (!m) continue
    if (m[1] < cutoffKey) out.push(n) // 字符串比较即时间序（YYYYMM 定长）
  }
  return out
}

/** 内部：把 last-hit.json 合并更新（读失败当空对象，写失败静默）。 */
function touchLastHit(dir, hits, nowMs) {
  const f = path.join(dir, 'last-hit.json')
  let map = {}
  try {
    map = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (!map || typeof map !== 'object' || Array.isArray(map)) map = {}
  } catch {
    map = {}
  }
  let changed = false
  for (const h of hits || []) {
    if (typeof h === 'string' && h) {
      map[h] = Number(nowMs)
      changed = true
    }
  }
  if (changed) fs.writeFileSync(f, JSON.stringify(map), 'utf8')
}

/**
 * 对外唯一入口：记录一次命中。
 * **永不抛异常**（条件①）：任何失败都吞掉并返回 false，调用方拿到的检索结果不受影响。
 * @returns {boolean} 是否真的写成功（仅供自检/诊断用，业务逻辑不许依赖它）
 */
export function recordHit({ dir = DEFAULT_HIT_DIR, op, q, hits, arm, ms, nowMs = Date.now(), filteredStale } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const line = JSON.stringify(entryFor({ op, q, hits, arm, ms, nowMs, filteredStale }))
    fs.appendFileSync(monthFile(dir, nowMs), line + '\n', 'utf8')
    touchLastHit(dir, op === 'read' ? hits : hits, nowMs)
    return true
  } catch {
    return false
  }
}

/** 启动时轮转：删掉 13 个月前的月文件。删除只走**显式绝对路径**，且单个失败不影响其它。 */
export function pruneOldFiles(dir = DEFAULT_HIT_DIR, nowMs = Date.now()) {
  const removed = []
  try {
    const names = fs.readdirSync(dir)
    for (const n of staleFiles(names, nowMs)) {
      const p = path.join(dir, n) // 显式拼出的绝对路径，非通配
      try {
        fs.unlinkSync(p)
        removed.push(p)
      } catch {
        /* 单个失败忽略 */
      }
    }
  } catch {
    /* 目录不存在等一律忽略 */
  }
  return removed
}
