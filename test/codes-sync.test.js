// codes-sync.test.js —— 队列 #46：`MEMORY_CODES` 枚举与实现抛出的 code 必须双向一致
//
// 病根（2026-11-03 R491 现场）：`write-meta.mjs` 一直直接返回 `code: 'WRITE_NO_KIND'` 这类裸字符串，
//   而 `MEMORY_CODES` 里根本没有这个键 ⇒ 按 code 路由的调用方拿到 `undefined`：
//   我写的断言 `assert.equal(post.code, MEMORY_CODES.WRITE_NO_KIND)` 实际是在比 `undefined`，
//   红了才发现 —— 判据「绿着但什么也没守」。
//
// 判据（本文件）：
//   ① 实现里**每一个** `code: '<CODE>'` 字面量都必须出现在 `MEMORY_CODES` 的取值里（缺一个就红并点名文件:行）；
//   ② 枚举里**每一个**取值都必须被实现用到（`code:` 字面量或 `MEMORY_CODES.KEY` 引用都算），
//      或在 ENUM_ONLY 里显式登记理由（防「枚举里躺着死键」）；
//   ③ 解析器自证：扫到的文件数、code 数、枚举键数都有下限 —— 解析失败必须红，不许静默恒真（L350）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LIB = path.join(HERE, '..', 'lib')
const ENUM_FILE = 'memory-store.mjs'

/** 枚举里有、实现里暂时没用到的键：必须逐条写明理由（默认空表 = 零豁免）。 */
export const ENUM_ONLY = {}

/** 从源码里解析 `export const MEMORY_CODES = { ... }` 的键值对。 */
export function parseEnum(src) {
  const head = 'export const MEMORY_CODES = {'
  const start = src.indexOf(head)
  if (start < 0) return null
  const end = src.indexOf('\n}', start)
  if (end < 0) return null
  const body = src.slice(start + head.length, end)
  const out = new Map()
  for (const line of body.split('\n')) {
    const m = /^\s*([A-Z][A-Z0-9_]*):\s*'([^']+)'\s*,?\s*$/.exec(line)
    if (m) out.set(m[1], m[2])
  }
  return out.size > 0 ? out : null
}

/** 实现里直接写死的 `code: '<CODE>'` 字面量（带行号）。 */
export function producedCodes(src) {
  const out = []
  src.split('\n').forEach((line, i) => {
    const re = /code:\s*'([A-Z][A-Z0-9_]*)'/g
    let m
    while ((m = re.exec(line))) out.push({ code: m[1], line: i + 1 })
  })
  return out
}

/** 实现里通过 `MEMORY_CODES.KEY` 引用的取值（带行号）。解析不到的键原样报出来。 */
export function referencedCodes(src, enumMap) {
  const out = []
  src.split('\n').forEach((line, i) => {
    const re = /MEMORY_CODES\.([A-Z][A-Z0-9_]*)/g
    let m
    while ((m = re.exec(line))) {
      const key = m[1]
      out.push({ key, code: enumMap.has(key) ? enumMap.get(key) : '??' + key, line: i + 1 })
    }
  })
  return out
}

/**
 * 双向对拍：返回 problems 数组（空 = 一致）。
 * @param {Map<string,string>} enumMap 枚举键→取值
 * @param {Array<{code:string,file?:string,line?:number}>} produced 实现里写死的 code 字面量
 * @param {{enumOnly?:Record<string,string>, referenced?:Array<{code:string,key?:string,line?:number}>}} opts
 */
export function judgeSync(enumMap, produced, opts = {}) {
  const enumOnly = opts.enumOnly || {}
  const referenced = opts.referenced || []
  const problems = []
  const values = new Set(enumMap.values())
  for (const p of produced) {
    if (!values.has(p.code)) problems.push(`实现抛出的 code 不在枚举里：${p.code}（${p.file}:${p.line}）`)
  }
  for (const r of referenced) {
    if (String(r.code).startsWith('??')) problems.push(`引用了枚举里不存在的键：${r.key}（line ${r.line}）`)
  }
  const used = new Set([...produced.map((p) => p.code), ...referenced.map((r) => r.code)])
  for (const [key, value] of enumMap) {
    if (used.has(value)) continue
    if (Object.prototype.hasOwnProperty.call(enumOnly, key)) {
      if (String(enumOnly[key]).trim().length < 10) problems.push(`枚举键 ${key} 登记了 ENUM_ONLY 但理由不足 10 字`)
      continue
    }
    problems.push(`枚举键 ${key}(${value}) 没有任何实现用到，也没登记 ENUM_ONLY 理由`)
  }
  return problems
}

const readLib = () => {
  const files = fs.readdirSync(LIB).filter((f) => f.endsWith('.mjs'))
  return files.map((f) => ({ file: f, src: fs.readFileSync(path.join(LIB, f), 'utf8') }))
}

test('codes-sync:枚举与实现双向一致（实现用的每个 code 都在枚举里，枚举里没有死键）', () => {
  const libs = readLib()
  assert.ok(libs.length >= 4, `lib 下至少该有 4 个 .mjs，实际 ${libs.length}（解析路径错了会让本判据恒真）`)
  const enumSrc = libs.find((x) => x.file === ENUM_FILE)
  assert.ok(enumSrc, `找不到枚举文件 ${ENUM_FILE}`)
  const enumMap = parseEnum(enumSrc.src)
  assert.ok(enumMap, '枚举解析失败（解析器坏了不许当通过）')
  assert.ok(enumMap.size >= 18, `枚举键至少 18 个（13 路径/写入 + 5 元数据），实际 ${enumMap.size}`)

  const produced = []
  const referenced = []
  for (const { file, src } of libs) {
    for (const p of producedCodes(src)) produced.push({ ...p, file })
    for (const r of referencedCodes(src, enumMap)) referenced.push({ ...r, file })
  }
  assert.ok(produced.length >= 5, `实现里至少该扫到 5 处 code 字面量，实际 ${produced.length}`)
  assert.ok(referenced.length >= 10, `实现里至少该扫到 10 处 MEMORY_CODES.X 引用，实际 ${referenced.length}`)

  const problems = judgeSync(enumMap, produced, { enumOnly: ENUM_ONLY, referenced })
  assert.deepEqual(problems, [], '枚举与实现不同步：\n  ' + problems.join('\n  '))
})

test('codes-sync:枚举自身合法（键值唯一、取值非空大写、不许有 undefined 兜底）', () => {
  const libs = readLib()
  const enumMap = parseEnum(libs.find((x) => x.file === ENUM_FILE).src)
  const values = [...enumMap.values()]
  assert.equal(new Set(values).size, values.length, '枚举取值必须唯一（重复值会让路由分不清）')
  for (const [k, v] of enumMap) {
    assert.match(v, /^[A-Z][A-Z0-9_]*$/, `取值 ${v}（键 ${k}）必须是全大写标识符`)
    assert.notEqual(v, 'undefined', `键 ${k} 不许把 undefined 当取值兜底`)
  }
})

test('codes-sync:解析器自证（坏输入必须判红，不许静默恒真）', () => {
  assert.equal(parseEnum('export const MEMORY_CODES = {'), null, '块没闭合必须返回 null')
  assert.equal(parseEnum('const X = 1'), null, '找不到枚举必须返回 null')
  const ok = parseEnum("export const MEMORY_CODES = {\n  A: 'A',\n  B: 'B',\n}")
  assert.equal(ok.size, 2, '正常块必须解析出 2 个键')
  assert.deepEqual(producedCodes("const x = { code: 'A' };"), [{ code: 'A', line: 1 }], '必须带行号')
  const problems = judgeSync(ok, [{ code: 'C', file: 'x.mjs', line: 3 }])
  assert.ok(problems.some((q) => /不在枚举里/.test(q)), '实现里有枚举外的 code 必须报')
  assert.ok(problems.some((q) => /x\.mjs:3/.test(q)), '问题必须点名文件:行')
  const unused = judgeSync(ok, [{ code: 'A', file: 'x.mjs', line: 1 }])
  assert.ok(unused.some((q) => /没有任何实现用到/.test(q) && /B/.test(q)), '枚举里没被用到的键必须点名')
  const exempt = judgeSync(ok, [{ code: 'A', file: 'x.mjs', line: 1 }], { enumOnly: { B: '这是保留给下游扩展的取值' } })
  assert.equal(exempt.length, 0, '登记了 ENUM_ONLY 且理由够长 ⇒ 放行')
  const short = judgeSync(ok, [{ code: 'A', file: 'x.mjs', line: 1 }], { enumOnly: { B: '短' } })
  assert.equal(short.length, 1, 'ENUM_ONLY 理由太短必须仍报（否则豁免变万能）')
  const refOk = judgeSync(ok, [], { referenced: [{ code: 'A' }, { code: 'B' }] })
  assert.equal(refOk.length, 0, '通过 MEMORY_CODES.X 引用的也算「被用到」')
  const refBad = judgeSync(ok, [], { referenced: [{ code: '??ZZ', key: 'ZZ', line: 7 }] })
  assert.ok(refBad.some((q) => /枚举里不存在的键/.test(q)), '引用不存在的键必须报')
})
