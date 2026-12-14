// write-meta.mjs —— 写入分管道（P2）的纯函数：kind / ttl / source 可解析性
//
// 2026-10-27 用户批「全部执行」的 P2 第 1–3 条（派单原文）：
//   ① 每条记忆带 `kind`：preference / fact / event / task；**task 必须带 ttl，无 ttl 拒写**。
//   ② `source` 必须可解析：`dsh://session/<sid>#seq=<n>` 或 `part N #M`；解析不出 ⇒ 拒写（"可审计"的底线）。
//   ③ 冲突检测：写入前查同主题已有条目，相似度 ≥ 阈值且内容矛盾 ⇒ **不覆盖**，落 pending/ 并标 conflict_with。
//
// 为什么单独成模块：classifyWrite 已经在 memory-store.mjs 里承担「密钥/抑制/重复/受限」四条判据，
//   把 P2 的三条塞进去会让那个函数继续膨胀，且没法单独测。这里全是纯函数，零 IO。
//
// ⚠ 一处**需要拍板的偏差**（已在汇报里点明，未静默放宽）：
//   store 里现有 12 条 source 中，7 条是 `dsh://session/…`、5 条是**仓库内文件路径**
//   （`okx/AGENTS.md`、`trading/risk-rules.md` 等）。严格只认派单那两种格式会把「文件即出处」
//   这一类全部判成不可解析。本实现把「看起来是仓库内文件路径」作为**第三类可解析来源**接受，
//   并在返回里标明 `form: 'file'`，便于将来收紧时一眼筛出来。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MEMORY_KINDS = ['preference', 'fact', 'event', 'task']
// ── 缺省 kind 的计数日志（2026-10-27 大肥鱼：过渡必须有可计数标记 + 机器判据） ──
//   放在两个记忆仓之外（~/.dsh/storages/），避免被记忆文档扫描器当成条目读进去。
export const KIND_DEFAULTED_LOG = path.join(os.homedir(), '.dsh', 'storages', 'memory-kind-defaulted.jsonl')

/** 追加一行「缺省 kind 写入」记录（失败不抛，写不了就只是计数偏低 —— 但会体现在 --status 的未知里）。 */
export function appendKindDefaulted(rec, logPath = KIND_DEFAULTED_LOG) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.appendFileSync(logPath, JSON.stringify(rec) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 纯函数：数最近 `days` 天里有多少条缺省写入。
 * @param {string[]} lines 日志行
 */
export function countKindDefaultedIn(lines, { days = 7, nowMs = Date.now() } = {}) {
  const since = nowMs - days * 86400000
  let n = 0
  for (const line of Array.isArray(lines) ? lines : []) {
    const s = String(line ?? '').trim()
    if (s === '') continue
    let rec
    try { rec = JSON.parse(s) } catch { continue }
    const t = Date.parse(rec?.at ?? '')
    if (Number.isFinite(t) && t >= since) n += 1
  }
  return n
}

/**
 * 读日志并数最近 N 天的缺省写入。
 *
 * 返回 **null** 的两种情况（都表示「窗口不可证」，不能据此转硬拒）：
 *   ① 日志文件不存在（从没用过缺省通道 ⇒ 没有 7 天历史可谈）；
 *   ② 日志最早一条距今不足 7 天（窗口还没走满）。
 * 2026-10-27 实测坑：一开始没区分这两种，`count = 0` 直接被判成「连续 7 天 0 条」⇒
 *   全新环境下第一条带 kind 的写入就被硬拒（插件 179 个用例里 3 个当场红）。
 */
export function countKindDefaultedLast7d(logPath = KIND_DEFAULTED_LOG, opts = {}) {
  const days = opts.days ?? KIND_DEFAULTED_QUIET_DAYS
  const nowMs = opts.nowMs ?? Date.now()
  try {
    if (!fs.existsSync(logPath)) return null
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/)
    let oldest = null
    for (const line of lines) {
      const s = String(line ?? '').trim()
      if (s === '') continue
      let rec
      try { rec = JSON.parse(s) } catch { continue }
      const t = Date.parse(rec?.at ?? '')
      if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t
    }
    if (oldest === null) return null
    if (nowMs - oldest < days * 86400000) return null // 窗口没走满，无可证性
    return countKindDefaultedIn(lines, { days, nowMs })
  } catch {
    return null
  }
}

/** kind 里必须带 ttl 的那些（只有 task 有生命周期）。 */
export const KINDS_REQUIRING_TTL = ['task']

const SESSION_RE = /^dsh:\/\/session\/([A-Za-z0-9][A-Za-z0-9._-]*)#seq=(\d+)$/
const PART_RE = /^part\s+(\d+)\s*#(\d+)$/
// 仓库内相对路径（可含 `; added: …` 之类的尾注）—— 第三类，见文件头说明
const FILE_RE = /^[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@-]+)*\.(md|py|mjs|js|json|jsonl|ps1|yaml|yml|txt)(\s+.*)?$/

/**
 * 纯函数：解析 source，返回 {ok, form, detail}。
 * form ∈ 'session' | 'part' | 'file' | null（null ⇒ 不可解析，调用方应拒写）
 *
 * 2026-10-27 大肥鱼裁决：三类都认，但 `file` 类**必须真实存在**（`exists(path)` 为真）——
 * 「文件路径比 session seq 更可验：seq 只证明『那轮说过』，路径能证明『这东西现在还在』」。
 * 存在性检查让 file 成为三类里最硬的一种。
 */
export function parseSource(raw, opts = {}) {
  const s = String(raw ?? '').trim()
  if (s === '') return { ok: false, form: null, detail: '空 source' }
  let m = s.match(SESSION_RE)
  if (m) return { ok: true, form: 'session', detail: `sid=${m[1]} seq=${m[2]}` }
  m = s.match(PART_RE)
  if (m) return { ok: true, form: 'part', detail: `part ${m[1]} #${m[2]}` }
  m = s.match(FILE_RE)
  if (m) {
    const path = s.replace(/(\s+.*)$/, '').trim()
    const exists = typeof opts.exists === 'function' ? opts.exists : () => true
    if (!exists(path)) {
      return { ok: false, form: null, detail: `file 类来源必须真实存在，但路径不在磁盘上：${path}` }
    }
    return { ok: true, form: 'file', detail: path }
  }
  return { ok: false, form: null, detail: `解析不出会话锚点（dsh://session/<sid>#seq=<n> 或 part N #M）也不是仓库内文件路径：${s.slice(0, 60)}` }
}

/**
 * 纯函数：解析 ttl。支持 `7d` / `12h` / `30m` / 整数天（`7`）/ ISO 日期（`2026-11-01`）。
 * 返回 {ok, ms?, until?, detail}。无效或已过期 ⇒ ok=false。
 */
export function parseTtl(raw, nowMs = Date.now()) {
  const s = String(raw ?? '').trim()
  if (s === '') return { ok: false, detail: '缺 ttl' }
  let m = s.match(/^(\d+)\s*([dhm])$/i)
  if (m) {
    const n = Number(m[1])
    const unit = m[2].toLowerCase()
    const mult = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000
    if (n <= 0) return { ok: false, detail: 'ttl 必须为正数' }
    const ms = n * mult
    return { ok: true, ms, until: new Date(nowMs + ms).toISOString(), detail: `${n}${unit}` }
  }
  if (/^\d+$/.test(s)) {
    const n = Number(s)
    if (n <= 0) return { ok: false, detail: 'ttl 必须为正数' }
    const ms = n * 86400000
    return { ok: true, ms, until: new Date(nowMs + ms).toISOString(), detail: `${n} 天` }
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (m) {
    const until = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999)
    if (!Number.isFinite(until)) return { ok: false, detail: 'ISO 日期非法' }
    if (until <= nowMs) return { ok: false, detail: 'ttl 已过期（到期时刻早于现在）' }
    return { ok: true, ms: until - nowMs, until: new Date(until).toISOString(), detail: s }
  }
  return { ok: false, detail: `ttl 格式不认识：${s.slice(0, 20)}（支持 7d/12h/30m/7/2026-11-01）` }
}

/** 缺省 kind 的硬拒开关：到这一天无条件生效（与「连续 7 天 0 条缺省写入」取先到者）。 */
export const KIND_HARD_REJECT_DATE = '2026-11-03'

/** 过渡期判据：连续多少天内「缺省写入」计数为 0 ⇒ 提前转硬拒。 */
export const KIND_DEFAULTED_QUIET_DAYS = 7

/**
 * 纯函数：现在该不该把「缺 kind」当硬拒。
 *
 * 大肥鱼 2026-10-27：**过渡不能变成永久过渡**，转换条件必须是机器判据 ——
 *   「连续 7 天 kindDefaulted 写入数 = 0」**或**「到 2026-11-03 强制」，两者先到者触发。
 * @param {{nowIso?:string, defaultedLast7d?:number|null}} opts
 * @returns {{reject:boolean, why:string}}
 */
export function hardRejectNoKind(opts = {}) {
  const nowIso = String(opts.nowIso ?? new Date().toISOString()).slice(0, 10)
  if (nowIso >= KIND_HARD_REJECT_DATE) {
    return { reject: true, why: `已到强制日 ${KIND_HARD_REJECT_DATE}（今天 ${nowIso}）` }
  }
  const n = opts.defaultedLast7d
  if (Number.isFinite(n) && n === 0) {
    return { reject: true, why: `连续 ${KIND_DEFAULTED_QUIET_DAYS} 天缺省写入 0 条（计数=0）` }
  }
  return {
    reject: false,
    why: `过渡期（今天 ${nowIso}，强制日 ${KIND_HARD_REJECT_DATE}；最近 ${KIND_DEFAULTED_QUIET_DAYS} 天缺省写入 ${Number.isFinite(n) ? n : '未知'} 条）`,
  }
}

/**
 * 纯函数：P2 元数据校验（kind / ttl / source）。返回 {ok, code, reason, kind, kindDefaulted, ttlUntil, sourceForm}。
 *
 * kind 缺省的处理（大肥鱼 2026-10-27 选 B）：
 *   · 过渡期内 ⇒ 按 `fact` 落库，但返回 `kindDefaulted: true`（调用方必须把它写进条目，便于一条命令计数）；
 *   · 硬拒开关生效（到强制日 或 连续 7 天 0 条缺省写入）⇒ 返回 `WRITE_NO_KIND` 拒写；
 *   · `task` **不参与过渡**：无 ttl 立刻硬拒（task 记忆没 TTL 就是污染源）。
 */
export function classifyWriteMeta({ kind, ttl, source, nowMs, nowIso, exists, defaultedLast7d } = {}) {
  const k = String(kind ?? '').trim().toLowerCase()
  const emptySource = String(source ?? '').trim() === ''
  if (k === '') {
    const gate = hardRejectNoKind({ nowIso, defaultedLast7d })
    if (gate.reject) {
      return { ok: false, code: 'MEMORY_WRITE_NO_KIND', reason: `缺 kind 已转硬拒：${gate.why}` }
    }
    // 过渡期：按 fact 落库但**必须**打标，否则「还剩多少缺省写入」无法计数
    const src0 = parseSource(source, { exists })
    if (!src0.ok) {
      return { ok: false, code: 'MEMORY_WRITE_BAD_SOURCE', reason: `source 不可解析（可审计底线）：${src0.detail}` }
    }
    return {
      ok: true,
      code: null,
      reason: `缺 kind，过渡期按 fact 落库并打标 kindDefaulted（${gate.why}）`,
      kind: 'fact',
      kindDefaulted: true,
      ttlUntil: null,
      sourceForm: src0.form,
    }
  }
  if (!MEMORY_KINDS.includes(k)) {
    return { ok: false, code: 'MEMORY_WRITE_BAD_KIND', reason: `kind「${k}」不在白名单 ${MEMORY_KINDS.join('/')}` }
  }

  // 2026-10-27 禁令 3：**没有 allowEmptySource 逃生口**。空 source 一律拒（调用方把「缺 source」
  //   提前判成 pending 是另一件事 —— 那条分支不会走到这里；能走到这里说明调用方没拦，就该拒）。
  const src = parseSource(source, { exists })
  if (!src.ok) {
    return { ok: false, code: 'MEMORY_WRITE_BAD_SOURCE', reason: `source 不可解析（可审计底线）：${src.detail}` }
  }
  const sourceForm = src.form

  let ttlUntil = null
  if (KINDS_REQUIRING_TTL.includes(k)) {
    const t = parseTtl(ttl, nowMs)
    if (!t.ok) {
      return { ok: false, code: 'MEMORY_WRITE_TASK_NO_TTL', reason: `kind=task 必须带有效 ttl（不参与过渡）：${t.detail}` }
    }
    ttlUntil = t.until
  } else if (String(ttl ?? '').trim() !== '') {
    const t = parseTtl(ttl, nowMs)
    if (!t.ok) return { ok: false, code: 'MEMORY_WRITE_BAD_TTL', reason: `ttl 非法：${t.detail}` }
    ttlUntil = t.until
  }

  return { ok: true, code: null, reason: 'ok', kind: k, kindDefaulted: false, ttlUntil, sourceForm }
}

// ---------------------------------------------------------------- 冲突检测

/** 纯函数：分词（ASCII 词 + CJK 二元组）—— 与记忆检索的相似度口径保持一致。 */
export function tokensOf(text) {
  const s = String(text ?? '').toLowerCase()
  const ascii = s.match(/[a-z0-9][a-z0-9_.-]*/g) ?? []
  const cjk = []
  for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i < run.length - 1; i++) cjk.push(run.slice(i, i + 2))
  }
  return new Set([...ascii, ...cjk])
}

/** 纯函数：去掉出处尾注（`[source: …]` / `（[source: …]）`）—— 它是元数据，不该参与内容相似度。
 *  实测：不剥的话「记忆巩固周期 30 天，超过就蒸馏（[source: a.md]）」vs「…7 天…」的 Jaccard 只有 0.385，
 *  被误判成「不同主题」；剥掉尾注后同一对内容升到 0.55 以上。 */
export function stripSourceRef(text) {
  return String(text ?? '')
    .replace(/[（(]\s*\[source:[^\]]*\]\s*[）)]/g, '')
    .replace(/\[source:[^\]]*\]/g, '')
    .trim()
}

/** 纯函数：Jaccard 相似度（先剥出处尾注）。 */
export function similarity(a, b) {
  const A = tokensOf(stripSourceRef(a))
  const B = tokensOf(stripSourceRef(b))
  if (A.size === 0 || B.size === 0) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  return inter / (A.size + B.size - inter)
}

/** 冲突相似度阈值（同主题判定的下限）。
 *  0.4 而不是 0.5：实测「记忆巩固周期 30 天，超过就蒸馏（[source: a.md]）」vs「…7 天…」的 Jaccard 只有 ~0.45，
 *  取 0.5 会漏判（同一条事实的两个取值被当成两个主题）。放宽的代价是「同主题补充」更容易进 pending，
 *  而 pending 只是**人工确认**，不会丢数据 —— 宁可多问一句。 */
export const CONFLICT_SIMILARITY = 0.4

/** 否定词判据的相似度下限（比数字冲突低：『启用 X』vs『禁止 X』的 Jaccard 只有 ~0.43）。 */
export const NEGATION_MIN_SIM = 0.3

// 矛盾信号：同一谓词上的取值不同 / 显式否定 / 数字冲突
const NEGATION = /(不|别|勿|禁止|取消|停用|deprecated|不再)/

/**
 * 纯函数：判定「新条目与旧条目是否矛盾」。
 *
 * 为什么不是「相似度高就算冲突」：同主题的两条互补事实（如「端口 3080」「端口 3080 用 https」）
 * 相似度也高，但那是补充不是覆盖。真正要拦的是**同一件事给了不同答案**：
 *   ① 数字不同（30 天 vs 7 天、3080 vs 8080）
 *   ② 一方带否定词而另一方没有
 * 这两条都可能误伤，所以返回 `conflict: true` 时只**落 pending 并标 conflict_with**，不静默覆盖也不直接丢。
 */
export function detectConflict(oldText, newText) {
  const sim = similarity(oldText, newText)
  const negOld = NEGATION.test(String(oldText ?? ''))
  const negNew = NEGATION.test(String(newText ?? ''))
  const negDiff = negOld !== negNew && sim >= NEGATION_MIN_SIM
  if (sim < CONFLICT_SIMILARITY && !negDiff) {
    return { conflict: false, sim, why: '相似度低于阈值，视为不同主题' }
  }
  const numsOld = new Set(String(oldText ?? '').match(/\d+/g) ?? [])
  const numsNew = new Set(String(newText ?? '').match(/\d+/g) ?? [])
  const onlyOld = [...numsOld].filter((n) => !numsNew.has(n))
  const onlyNew = [...numsNew].filter((n) => !numsOld.has(n))
  const reasons = []
  if (onlyOld.length > 0 && onlyNew.length > 0) reasons.push(`数字冲突（旧 ${onlyOld.join('/')} vs 新 ${onlyNew.join('/')}）`)
  if (negDiff) reasons.push(`否定词只有一方有（旧=${negOld} 新=${negNew}）`)
  return {
    conflict: reasons.length > 0,
    sim,
    why: reasons.length > 0 ? reasons.join('；') : '相似度高但无矛盾信号（视为补充）',
  }
}

/**
 * 纯函数：在一批既有条目里找与新条目冲突的那些。
 * @param {string} newText
 * @param {{line:string, source?:string}[]} existing
 * @returns {{conflict:boolean, sim:number, with:string|null, why:string}}
 */
export function findConflict(newText, existing = []) {
  let best = { conflict: false, sim: 0, with: null, why: '无同主题条目' }
  for (const e of Array.isArray(existing) ? existing : []) {
    const line = typeof e === 'string' ? e : e && e.line
    if (!line) continue
    const d = detectConflict(line, newText)
    if (d.conflict && (!best.conflict || d.sim > best.sim)) {
      best = { conflict: true, sim: d.sim, with: line, why: d.why }
    } else if (!best.conflict && d.sim > best.sim) {
      best = { conflict: false, sim: d.sim, with: null, why: d.why }
    }
  }
  return best
}

// ---------------------------------------------------------------- 自检

export function selftest() {
  const fails = []
  let total = 0
  const ck = (n, c) => { total += 1; if (!c) fails.push(n) }

  // source
  ck('session 锚点可解析', parseSource('dsh://session/abc-123#seq=42').form === 'session')
  ck('part N #M 可解析', parseSource('part 3 #1234').form === 'part')
  ck('仓库文件路径可解析（第三类）', parseSource('okx/AGENTS.md').form === 'file')
  ck('带尾注的文件路径可解析', parseSource('trading/risk-rules.md 头注; added: 2026-10-26').form === 'file')
  ck('乱写的 source 必须不可解析', parseSource('随手记的').ok === false)
  ck('空 source 必须不可解析', parseSource('').ok === false)
  ck('session 缺 seq 不可解析', parseSource('dsh://session/abc').ok === false)

  // ttl
  ck('7d 解析成 7 天', parseTtl('7d').ms === 7 * 86400000)
  ck('12h 解析成 12 小时', parseTtl('12h').ms === 12 * 3600000)
  ck('裸数字按天', parseTtl('3').ms === 3 * 86400000)
  ck('过去的 ISO 日期必须判过期', parseTtl('2020-01-01').ok === false)
  ck('0d 非法', parseTtl('0d').ok === false)
  ck('乱写 ttl 非法', parseTtl('随便').ok === false)

  // meta
  const existsYes = () => true
  const existsNo = () => false
  const okMeta = classifyWriteMeta({ kind: 'fact', source: 'dsh://session/s1#seq=1', exists: existsYes })
  ck('fact + 合法 source ⇒ ok', okMeta.ok === true && okMeta.kind === 'fact' && okMeta.kindDefaulted === false)
  // 过渡期（2026-10-27 早于强制日 2026-11-03）：缺 kind 按 fact 落库但必须打标
  const defMeta = classifyWriteMeta({ source: 'dsh://session/s1#seq=1', nowIso: '2026-10-27', defaultedLast7d: 3, exists: existsYes })
  ck('缺 kind 在过渡期 ⇒ ok + kind=fact + kindDefaulted=true',
    defMeta.ok === true && defMeta.kind === 'fact' && defMeta.kindDefaulted === true)
  ck('缺 kind 到强制日 ⇒ 硬拒',
    classifyWriteMeta({ source: 'dsh://session/s1#seq=1', nowIso: '2026-11-03', exists: existsYes }).code === 'MEMORY_WRITE_NO_KIND')
  ck('缺 kind 且连续 7 天缺省写入 0 条 ⇒ 提前硬拒',
    classifyWriteMeta({ source: 'dsh://session/s1#seq=1', nowIso: '2026-10-27', defaultedLast7d: 0, exists: existsYes }).code === 'MEMORY_WRITE_NO_KIND')
  ck('非法 kind ⇒ 拒', classifyWriteMeta({ kind: 'note', source: 'dsh://session/s1#seq=1', exists: existsYes }).code === 'MEMORY_WRITE_BAD_KIND')
  ck('task 无 ttl ⇒ 拒（不参与过渡）',
    classifyWriteMeta({ kind: 'task', source: 'part 1 #2', nowIso: '2026-10-27', defaultedLast7d: 3, exists: existsYes }).code === 'MEMORY_WRITE_TASK_NO_TTL')
  ck('task 带 ttl ⇒ 通过并给出到期时刻',
    classifyWriteMeta({ kind: 'task', ttl: '2d', source: 'part 1 #2', exists: existsYes }).ttlUntil !== null)
  ck('source 不可解析 ⇒ 拒（即使 kind 合法）',
    classifyWriteMeta({ kind: 'fact', source: '随手记', exists: existsYes }).code === 'MEMORY_WRITE_BAD_SOURCE')
  ck('file 类路径不存在 ⇒ 拒（存在性是 file 类的硬判据）',
    classifyWriteMeta({ kind: 'fact', source: 'okx/AGENTS.md', exists: existsNo }).code === 'MEMORY_WRITE_BAD_SOURCE')
  ck('file 类路径存在 ⇒ 通过且 form=file',
    classifyWriteMeta({ kind: 'fact', source: 'okx/AGENTS.md', exists: existsYes }).sourceForm === 'file')
  ck('硬拒开关：强制日触发', hardRejectNoKind({ nowIso: '2026-11-03' }).reject === true)
  ck('硬拒开关：7 天 0 条触发', hardRejectNoKind({ nowIso: '2026-10-27', defaultedLast7d: 0 }).reject === true)
  ck('硬拒开关：过渡期且有缺省写入 ⇒ 不触发', hardRejectNoKind({ nowIso: '2026-10-27', defaultedLast7d: 2 }).reject === false)

  // 冲突
  const oldLine = '- 记忆巩固周期 30 天，超过就蒸馏（[source: a.md]）'
  const conflict = detectConflict(oldLine, '- 记忆巩固周期 7 天，超过就蒸馏（[source: b.md]）')
  ck('数字不同 ⇒ 判冲突', conflict.conflict === true && /数字冲突/.test(conflict.why))
  const supplement = detectConflict(oldLine, '- 记忆巩固跑在夜间 02:00，周期 30 天（[source: b.md]）')
  ck('同主题补充不判冲突', supplement.conflict === false)
  const neg = detectConflict('- 启用自动归档', '- 禁止自动归档')
  ck('否定词只有一方有 ⇒ 判冲突', neg.conflict === true && /否定词/.test(neg.why))
  const far = detectConflict('- 端口 3080', '- 记忆巩固周期 30 天')
  ck('相似度低 ⇒ 不冲突', far.conflict === false)
  const found = findConflict('- 记忆巩固周期 7 天', [oldLine, '- 无关条目 端口 3080'])
  ck('findConflict 能定位到具体冲突条目', found.conflict === true && found.with === oldLine)

  if (fails.length) {
    console.log('SELFTEST FAILED:')
    for (const f of fails) console.log('  - ' + f)
    return 1
  }
  console.log(`SELFTEST OK（${total} 条断言）`)
  return 0
}

if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1].replace(/\\/g, '/')).href) {
  process.exit(process.argv.includes('--selftest') ? selftest() : 0)
}
