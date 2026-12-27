/**
 * dsh-dilabs v0.6.0 — 海豚实验室（DiLabs / Dolphin）DSH Host 插件。
 *
 *  - 实时发现账号可见的实训营课程、实验和进度（不再依赖硬编码课程表）。
 *  - Notebook：用户自带 OpenAI-compatible 模型补写/修正代码；通过平台 Jupyter
 *    kernel 真实执行，按真实错误多轮修复，再提交真实执行计数。
 *  - 命令行：可选模型生成命令计划，经 Dolphin 浏览器终端的平台 WebSocket
 *    网关在真实隔离实验机执行；保存真实退出码/输出，或生成如实标注的 DOCX。
 *
 * 配置了模型 ≠ 保证所有实验通过；工具返回真实执行状态、失败计数和平台进度。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import {
  resolveModelConfig, makeModel, extractPythonCode, sourceLines, formatCellError,
  generateCellCode, generateVmPlan, parseVmPlan,
} from './lib/model.js'
import { runWorker } from './lib/worker.js'
import { createQuizApi, answerAssessment } from './lib/quiz.js'

export const name = 'dilabs'
export const inject = ['tools']

export const Config = Schema.object({
  /** 浏览器登录后的 Cookie 原文；留空读取 ~/.dilabs/cookie.txt。仅在本机使用。 */
  cookie: Schema.string().role('secret').default(''),
  baseUrl: Schema.string().default('https://labs.wd.dilabs.cn'),
  /** 0=自动读取账号当前进行中的实训营；也可填数字固定到指定实训营。 */
  trainingCampId: Schema.natural().default(0),
  timeoutSec: Schema.natural().default(180),
  /** BYOK：任何 OpenAI-compatible /chat/completions 服务。勿在公开仓库提交密钥。 */
  modelBaseUrl: Schema.string().default(''),
  modelName: Schema.string().default(''),
  modelApiKey: Schema.string().role('secret').default(''),
  modelTimeoutSec: Schema.natural().default(120),
  /** auto：有模型用模型、无模型回退教材示例；model：必须用模型；examples：只用教材示例。 */
  generationMode: Schema.string().default('auto'),
  /** Notebook 执行失败后最多让模型修复并重跑的轮数（0 可关闭）。 */
  maxFixRounds: Schema.natural().default(2),
  /** 用于真实执行 Notebook/VM终端的本机 Python 命令；依赖 requests、websocket-client。 */
  pythonExecutable: Schema.string().default('python'),
  jupyterTimeoutSec: Schema.natural().default(120),
  workerTimeoutSec: Schema.natural().default(1800),
  /** true 且有模型时通过真实 VM 终端执行；false 则生成如实的指南学习报告。 */
  vmExecution: Schema.boolean().default(true),
  vmStepTimeoutSec: Schema.natural().default(60),
})

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143 Safari/537.36 Edg/143'
const UPLOAD = 'https://upload.wd.dilabs.cn'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function resolveCookie(settings) {
  if (settings.cookie?.trim()) return settings.cookie.trim()
  const file = path.join(os.homedir(), '.dilabs', 'cookie.txt')
  try {
    return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim()
  } catch {
    throw new Error(`未配置 Cookie，且无法读取 ${file}`)
  }
}

export function makeClient(settings, cookie, { fetchImpl = fetch } = {}) {
  const base = settings.baseUrl.replace(/\/+$/, '')
  const timeout = Math.max(5, settings.timeoutSec || 180) * 1000
  const headers = { Cookie: cookie, 'User-Agent': UA, Accept: 'application/json' }

  async function request(url, { method = 'GET', body, raw = false, noThrow = false } = {}) {
    let response
    try {
      response = await fetchImpl(url, {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      throw new Error(`${method} ${new URL(url).pathname} 网络失败: ${error.message}`)
    }
    if (!raw && !noThrow && !response.ok) {
      throw new Error(`${method} ${new URL(url).pathname} → HTTP ${response.status}`)
    }
    const text = await response.text()
    let json
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    if (!raw) {
      if (!json) throw new Error(`${method} ${new URL(url).pathname} → 非 JSON 响应 (${response.status})`)
      if (noThrow) return json
      if (response.ok && json.status?.code !== undefined && json.status.code !== 200) {
        throw new Error(`${method} ${new URL(url).pathname} → ${json.status.code} ${json.status.message || ''}`)
      }
      return json
    }
    return { status: response.status, ok: response.ok, text, json }
  }

  const campIdFor = (rec) => Number(rec?.training_camp_id ?? rec?.trainingCampId ?? settings.trainingCampId) || 0

  async function progress(courseId, campId = settings.trainingCampId) {
    if (!(Number(campId) > 0)) throw new Error('读取实验进度需要有效的 trainingCampId')
    const params = new URLSearchParams({ course_from: 'official', training_camp_id: String(campId) })
    const result = await request(`${base}/school-api/v1/student/course/${courseId}/labs-list?${params}`)
    return result.data || {}
  }

  async function closeLab(rec) {
    try {
      const q = new URLSearchParams({
        course_id: String(rec.course_id), training_camp_id: String(campIdFor(rec)), env_id: '',
      })
      await request(`${base}/my-labs/v2/close-lab/official/${encodeURIComponent(rec.lab_no)}?${q}`, { noThrow: true })
    } catch { /* best effort */ }
  }

  function triggerStoppedReset(rec) {
    const q = new URLSearchParams({
      course_id: String(rec.course_id), status: 'START',
      training_camp_id: String(campIdFor(rec)), width: '930', height: '543',
    })
    void request(`${base}/my-labs/v2/reset-lab/official/${encodeURIComponent(rec.lab_no)}?${q}`, { noThrow: true }).catch(() => {})
  }

  async function startLab(rec) {
    const q = new URLSearchParams({
      get_content: 'true', course_id: String(rec.course_id), training_camp_id: String(campIdFor(rec)),
    })
    let last = ''
    let resetTriggered = false
    for (let attempt = 1; attempt <= 120; attempt++) {
      const response = await request(`${base}/my-labs/v2/start-tool/official/${encodeURIComponent(rec.lab_no)}?${q}`, { noThrow: true })
      const status = response.status || {}
      const data = response.data || {}
      const third = data.third_url || ''
      if (status.code === 200 && data.status === 'STOPPED' && !resetTriggered) {
        resetTriggered = true
        triggerStoppedReset(rec)
      }
      if (status.code === 200 && data.status === 'STARTED' && third.includes('/notebooks/')) {
        const host = new URL(third).origin
        try {
          const ready = await fetchImpl(`${host}/api/sessions`, { headers, signal: AbortSignal.timeout(8000) })
          if (ready.status === 200) {
            if (!data.jupyter_content?.content) {
              const notebookPath = third.split('/notebooks/')[1].split(/[?#]/)[0]
              const content = await request(`${host}/api/contents/${notebookPath}?content=1`)
              data.jupyter_content = content
            }
            return data
          }
          last = `jupyter HTTP ${ready.status}`
        } catch (error) { last = `jupyter: ${error.message}` }
      } else {
        last = `${status.code || response.status}: ${data.status || status.message || 'not ready'}`
      }
      await sleep(resetTriggered ? 2500 : 1500)
    }
    throw new Error(`启动实验 ${rec.lab_no} 超时 (${last})`)
  }

  async function startGuide(rec) {
    const q = new URLSearchParams({
      get_content: 'true', course_id: String(rec.course_id), training_camp_id: String(campIdFor(rec)),
    })
    let last = ''
    let resetTriggered = false
    for (let attempt = 1; attempt <= 120; attempt++) {
      try {
        const response = await request(`${base}/my-labs/v2/start-tool/official/${encodeURIComponent(rec.lab_no)}?${q}`, { noThrow: true })
        const data = response.data || {}
        if (response.status?.code === 200 && data.status === 'STARTED') return data
        if (response.status?.code === 200 && data.status === 'STOPPED' && !resetTriggered) {
          resetTriggered = true
          triggerStoppedReset(rec)
        }
        last = `${response.status?.code || '?'}: ${data.status || response.status?.message || 'not ready'}`
      } catch (error) { last = error.message }
      await sleep(resetTriggered ? 2500 : 1500)
    }
    throw new Error(`启动命令行实验 ${rec.lab_no} 超时 (${last})`)
  }

  async function sshCredentials(rec) {
    const q = new URLSearchParams({
      lab_no: rec.lab_no, lab_from: 'official', env_id: '', node: '',
      training_camp_id: String(campIdFor(rec)),
    })
    const response = await request(`${base}/lab/api/ssh-connect?${q}`)
    const d = response.data || {}
    // ssh_address 是分配给容器的可达公网/宿主机 SSH 入口；host 可能是仅集群内可达的容器内网地址。
    const host = d.ssh_address || d.host
    if (!host || !d.username || !d.password) throw new Error('平台没有返回可用的 SSH 连接信息')
    return { host, port: Number(d.port) || 22, username: d.username, password: d.password }
  }

  /** 平台浏览器终端：与官方实验页使用同一已认证 WebSocket，不依赖可能有内网地址的 SSH。 */
  async function terminalConnection(rec) {
    const cfg = await request(`${base}/user-home/v1/domain_config`)
    const third = cfg.data?.config?.third_url || {}
    const domain = typeof third.engineering_tws_domain === 'string' ? third.engineering_tws_domain.trim() : ''
    if (!domain) throw new Error('平台 domain_config 未返回浏览器终端地址')
    const configuredScheme = third.engineering_tws
    const scheme = ['ws', 'wss'].includes(configuredScheme) ? configuredScheme : (base.startsWith('https:') ? 'wss' : 'ws')
    const query = new URLSearchParams({ lab_no: rec.lab_no, lab_from: 'official', cols: '120', rows: '30', binary: '1' })
    return { wsUrl: `${scheme}://${domain}/ws/terminal/?${query}`, transport: 'dolphin-terminal' }
  }

  return { request, progress, closeLab, startLab, startGuide, sshCredentials, terminalConnection, base, cookie, headers: { ...headers } }
}

/** 模型生成用：把教师示例 Python 代码块填入教师示例要求的空白单元格。 */
export function autofillNotebook(notebook) {
  const cells = notebook.cells || []
  const changed = []
  let recentPython = null
  cells.forEach((cell, index) => {
    const source = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '')
    if (cell.cell_type === 'markdown') {
      const blocks = [...source.matchAll(/```(?:python|py)?[ \t]*\r?\n([\s\S]*?)```/gi)]
      if (blocks.length) recentPython = blocks.at(-1)[1].trimEnd()
      return
    }
    if (cell.cell_type !== 'code') return
    const todo = source.includes('请在这里填写') || /^\s*#\s*请输入代码\s*[:：]?\s*$/.test(source)
    if (todo && recentPython) {
      cell.source = recentPython.split(/(?<=\n)/)
      cell.outputs = []
      cell.execution_count = null
      changed.push(index)
    }
  })
  return changed
}

export function isPlaceholderSource(source) {
  const text = Array.isArray(source) ? source.join('') : String(source || '')
  return !text.trim() || text.includes('请在这里填写') || /^\s*#\s*请输入代码\s*[:：]?\s*$/.test(text)
}

export function placeholderCells(notebook) {
  return (notebook.cells || []).map((cell, index) => ({ cell, index }))
    .filter(({ cell }) => cell.cell_type === 'code' && !cell.isSaq && isPlaceholderSource(cell.source))
    .map(({ index }) => index)
}

export function failedCellIndices(notebook) {
  const rows = []
  for (const [index, cell] of (notebook.cells || []).entries()) {
    if (cell.cell_type !== 'code' || cell.isSaq) continue
    const src = Array.isArray(cell.source) ? cell.source.join('') : String(cell.source || '')
    if (!src.trim()) continue
    const hasError = (cell.outputs || []).some((out) => out?.output_type === 'error' ||
      (out?.output_type === 'stream' && String(out.text || '').includes('Traceback (most recent call last)')))
    if (hasError || (!cell.execution_count && !(cell.outputs || []).length)) rows.push(index)
  }
  return rows
}

export function summarizeNotebook(nb) {
  const code = (nb.cells || []).filter((c) => c.cell_type === 'code' && !c.isSaq)
  const nonEmpty = code.filter((c) => !isPlaceholderSource(c.source))
  const hasError = (c) => (c.outputs || []).some((out) => out?.output_type === 'error' || (out?.output_type === 'stream' && String(out.text || '').includes('Traceback (most recent call last)')))
  const failed = nonEmpty.filter(hasError).length
  const unexecuted = nonEmpty.filter((c) => !hasError(c) && !c.execution_count).length
  return { total: code.length, empty: code.length - nonEmpty.length, failed, unexecuted }
}

/** 把平台指南的富文本清洗为可读纯文本。 */
export function stripGuideHtml(raw, limit = 5000) {
  let text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ldquo: '“', rdquo: '”', mdash: '—', ndash: '–', hellip: '…' }
  text = text
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { const n = parseInt(h, 16); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m })
    .replace(/&#(\d+);/g, (m, d) => { const n = parseInt(d, 10); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m })
    .replace(/&([a-z]+);/gi, (m, key) => named[key.toLowerCase()] ?? m)
  return text.replace(/[ \t\f\v]+/g, ' ').split('\n').map((line) => line.trim()).filter(Boolean).join('\n').slice(0, limit)
}

function xmlText(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function docxParagraph(text, { bold = false, size = 20, center = false } = {}) {
  return `<w:p><w:pPr>${center ? '<w:jc w:val="center"/>' : ''}</w:pPr><w:r><w:rPr>${bold ? '<w:b/>' : ''}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xmlText(text)}</w:t></w:r></w:p>`
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 生成不压缩（STORE）的最小合法 ZIP；足以承载无外部模板依赖的 DOCX。 */
function zipStore(entries) {
  const parts = []
  const central = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28)
    parts.push(local, nameBuf, data)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(0, 10); entry.writeUInt16LE(0, 12); entry.writeUInt16LE(0x21, 14)
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(nameBuf.length, 28); entry.writeUInt32LE(offset, 42)
    central.push(entry, nameBuf)
    offset += local.length + nameBuf.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

function outputLines(label, text, maxLines = 18, maxChars = 1600) {
  const value = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!value) return []
  const lines = value.split('\n')
  const kept = lines.slice(0, maxLines).map((line) => line.slice(0, 500))
  if (lines.length > maxLines || value.length > maxChars) kept.push(`…（输出已截断，原始 ${lines.length} 行 / ${value.length} 字符）`)
  return [`${label}:`, ...kept]
}

/**
 * 生成完整 WordprocessingML DOCX；纯内存操作，无原生依赖。
 * run：null=仅指南学习报告；{commands:[...], attempts, transport}=真实 VM 终端执行记录。
 */
export function buildGuideDocx(rec, steps = [], total = steps.length, run = null) {
  const executed = Boolean(run?.executed && Array.isArray(run.commands))
  const paragraphs = [
    docxParagraph(rec.lab_name || rec.labNo || rec.lab_no, { bold: true, size: 34, center: true }),
    docxParagraph(`课程：${rec.course_name || rec.course_id || ''}    实验编号：${rec.lab_no || rec.labNo || ''}    实验 ID：${rec.lab_id || rec.labId || ''}`, { center: true }),
    docxParagraph(executed ? '实验指南与 VM 实际执行记录' : '实验指南整理与学习报告', { bold: true, size: 28, center: true }),
    executed
      ? docxParagraph('说明：本报告包含通过平台浏览器终端网关在隔离实验机中运行命令的真实退出码与输出摘录，并整理平台指南步骤。命令由自动计划生成，输出为执行时采集；平台报告流程进度不等同于技能评测分数。')
      : docxParagraph('说明：本报告依据平台提供的实验指南与步骤标题整理，用于记录实验流程与学习要点；未在虚拟机中独立执行全部命令。具体操作以平台实验环境为准。'),
  ]
  steps.forEach((step, index) => {
    const item = typeof step === 'object' && step !== null ? step : { title: String(step) }
    const title = stripGuideHtml(item.title || item.name || `步骤 ${index + 1}`, 220) || `步骤 ${index + 1}`
    paragraphs.push(docxParagraph(`${index + 1}. ${title}`, { bold: true, size: 26 }))
    let raw = item.content
    if (raw === undefined || raw === null) raw = item.rich_text ?? item.description ?? item.text ?? ''
    const body = stripGuideHtml(raw, 4500)
    if (body) {
      for (const line of body.split('\n').slice(0, 180)) {
        if (line.trim()) paragraphs.push(docxParagraph(line.trim().slice(0, 1800)))
      }
    } else {
      paragraphs.push(docxParagraph('本步骤为实验流程环节，按照平台指南给出的顺序在实验环境中完成并验证结果。'))
    }
  })
  if (!steps.length && total > 0) paragraphs.push(docxParagraph(`平台指南共 ${total} 个流程节点；本次未返回逐项正文，以平台实验页面为准。`))

  if (executed) {
    const commands = run.commands
    const ok = commands.filter((c) => Number(c.exitStatus) === 0).length
    paragraphs.push(docxParagraph('隔离实验机实际执行记录', { bold: true, size: 28 }))
    paragraphs.push(docxParagraph(`执行方式：Dolphin 浏览器终端（平台 WebSocket 网关，真实 bash）；计划尝试 ${run.attempts || 1} 轮；记录命令 ${commands.length} 条；退出码为 0 的 ${ok} 条；其余 ${commands.length - ok} 条。`))
    commands.forEach((cmd, index) => {
      const status = Number(cmd.exitStatus)
      const flag = status === 0 ? '成功' : cmd.timedOut ? '超时' : `退出码 ${status}`
      paragraphs.push(docxParagraph(`命令 ${index + 1}：${cmd.title || ''}（${flag}，${cmd.seconds ?? '?'}s）`, { bold: true, size: 24 }))
      paragraphs.push(docxParagraph(`$ ${String(cmd.command || '').slice(0, 2600)}`))
      for (const line of outputLines(cmd.streamsMerged ? '终端输出（stdout+stderr 合并）' : 'stdout', cmd.stdout)) paragraphs.push(docxParagraph(line.slice(0, 900)))
      for (const line of outputLines('stderr', cmd.stderr, 12)) paragraphs.push(docxParagraph(line.slice(0, 900)))
    })
  }

  paragraphs.push(docxParagraph('总结', { bold: true, size: 28 }))
  paragraphs.push(docxParagraph(executed
    ? '本报告记录了模型依据指南拟定的真实命令及其输出，用于复盘实验流程与验证点；执行成功或失败均以所列退出码与输出为准。'
    : '通过本次指南学习，了解该实验场景的目标、关键步骤与验证要点。后续可在开放实验环境中复现并记录实际执行输出，以进一步巩固。'))
  paragraphs.push(docxParagraph(executed
    ? '再次说明：平台报告流程进度反映的是报告提交/流程推进，不等同于实际技能评测通过。'
    : '再次说明：平台报告进度反映的是报告提交流程，不等同于实际技能评测通过。'))
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
  const relationships = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
  return zipStore([['[Content_Types].xml', contentTypes], ['_rels/.rels', relationships], ['word/document.xml', document]])
}

async function fetchJson(url, options, label) {
  const response = await fetch(url, options)
  const json = await response.json().catch(() => null)
  if (!response.ok || !json) throw new Error(`${label} HTTP ${response.status}`)
  if (json.status?.code !== undefined && json.status.code !== 200) throw new Error(`${label} → ${json.status.code} ${json.status.message || ''}`)
  return json
}

async function uploadDocx(client, settings, rec, doc) {
  const fileName = `${rec.lab_no}_report.docx`
  const md5 = createHash('md5').update(doc).digest('hex')
  const profile = await client.request(`${client.base}/user-home/v1/info/profile`)
  const user = profile.data?.userinfo || {}
  const uid = Number(user.id), uname = user.username
  if (!uid || !uname) throw new Error('无法读取上传账号资料')
  client.headersForUpload = { Cookie: client.cookie, 'User-Agent': UA, Referer: `${client.base}/` }
  const check = new URLSearchParams({ file_md5: md5, upload_type: 'users', username: uname, user_id: String(uid), client_type: 'student' })
  const tokenJson = await fetchJson(`${UPLOAD}/backend/api/upload/check/?${check}`, { headers: client.headersForUpload }, '上传预检')
  const token = tokenJson.data?.token
  if (!token) throw new Error('上传预检未返回 token')
  const form = new FormData()
  for (const [key, value] of Object.entries({
    client_type: 'student', async_processing: 'true', file_md5: md5, chunk_index: '1', chunk_md5: md5,
    total_chunks: '1', file_name: fileName, token, upload_type: 'users', file_share: 'public', file_path: String(uid),
  })) form.append(key, value)
  form.append('file', new Blob([doc], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), fileName)
  const started = await fetchJson(`${UPLOAD}/backend/api/upload/`, { method: 'POST', headers: client.headersForUpload, body: form }, '上传报告')
  let info = started.data || {}
  if (info.processing) {
    const query = new URLSearchParams({ token, task_id: info.task_id, file_md5: md5, upload_type: 'users', client_type: 'student' })
    for (let attempt = 0; attempt < 45; attempt++) {
      await sleep(Math.max(1000, Math.min(Number(info.poll_after || 2) * 1000, 5000)))
      const polled = await fetchJson(`${UPLOAD}/backend/api/upload/?${query}`, { headers: client.headersForUpload }, '轮询上传')
      info = polled.data || {}
      if (['completed', 'failed'].includes(info.upload_state)) break
    }
    if (info.upload_state !== 'completed') throw new Error(`上传未完成: ${info.upload_state || 'unknown'}`)
  }
  if (!info.save_url) throw new Error('上传未返回 save_url')
  return { name: fileName, save_url: info.save_url.replace(/^\/+/, ''), show_url: info.show_url || `${UPLOAD}/${info.save_url.replace(/^\/+/, '')}`, bytes: doc.length }
}

export async function fetchGuideSteps(client, rec) {
  const stepResponse = await client.request(`${client.base}/my-labs/v2/labs-step/official/${encodeURIComponent(rec.lab_no)}`, {
    method: 'POST', body: { lab_from: 'official', lab_no: rec.lab_no },
  })
  const data = stepResponse.data || {}
  let guide = data.new_content || {}
  if (typeof guide === 'string') guide = JSON.parse(guide)
  const steps = Array.isArray(guide.steps) ? guide.steps : []
  const total = Math.max(Number(data.total || data.step_total || 0) || 0, steps.length)
  if (!total) throw new Error(`平台未返回 ${rec.lab_no} 的指南步骤总数`)
  return { steps, total, raw: data }
}

function guideTextForModel(steps) {
  return steps.map((step, index) => {
    const item = typeof step === 'object' && step !== null ? step : { title: String(step) }
    let raw = item.content
    if (raw === undefined || raw === null) raw = item.rich_text ?? item.description ?? item.text ?? ''
    return `## ${index + 1}. ${stripGuideHtml(item.title || item.name || '', 220)}\n${stripGuideHtml(raw, 5000)}`
  }).join('\n\n').slice(0, 24000)
}

async function saveNotebook(client, host, pathname, notebook) {
  const saved = await client.request(`${host}/api/contents/${pathname}`, {
    method: 'PUT', body: { type: 'notebook', format: 'json', content: notebook }, raw: true,
  })
  if (!saved.ok) throw new Error(`保存 Notebook 失败 HTTP ${saved.status}`)
}

async function registerAndSubmitReport(client, rec, uploaded, content) {
  const registered = await client.request(`${client.base}/report/api/upload_file_to_tmp/`, {
    method: 'POST', body: { file_list: [{ upload_file_path: uploaded.save_url, original_name: uploaded.name }] },
  })
  const fileId = registered.data?.file_id_list?.[0]?.id
  if (!fileId) throw new Error('报告附件登记失败')
  const created = await client.request(`${client.base}/report/api/lab_report/create/v2`, {
    method: 'POST',
    body: {
      lab_no: rec.lab_no, course_id: Number(rec.course_id), lab_from: 'official', course_from: 'official',
      attach: [{ id: fileId, original_name: uploaded.name, path: uploaded.show_url, file_type: 5 }],
      content, report_template_id: 0,
    },
  })
  const reportId = created.data?.info?.id
  if (!reportId) throw new Error('报告保存失败')
  await client.request(`${client.base}/jupyter-api/v1/lab_report/lab_no/${encodeURIComponent(rec.lab_no)}`, {
    method: 'POST',
    body: { lab_no: rec.lab_no, course_id: Number(rec.course_id), lab_from: 'official', course_from: 'official', report_template_id: 0, report_ipynb_to_pdf: false },
  })
  return { reportId, content }
}

async function pollProgress(client, rec) {
  let progress = 0, courseProgress = null
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(1500)
    const p = await progressFor(client, rec.course_id, rec.training_camp_id)
    courseProgress = p.courseProgress ?? null
    progress = p.byId.get(rec.lab_id) ?? 0
    if (progress === 100) return { progress, courseProgress }
  }
  return { progress, courseProgress }
}

async function solveGuideLab(client, settings, rec) {
  const startedAt = Date.now()
  const { steps, total } = await fetchGuideSteps(client, rec)
  let savedSteps = 0
  for (let current = 1; current <= total; current++) {
    const result = await client.request(`${client.base}/my-labs/v1/save-lab-progress`, {
      method: 'POST', body: { lab_id: rec.lab_id, lab_from: 'official', total, current_item: current }, noThrow: true,
    })
    if (result.status?.code === 200) savedSteps++
    await sleep(250)
  }
  if (!savedSteps) throw new Error('平台未接受任何指南进度')
  const doc = buildGuideDocx({ ...rec, steps, total }, steps, total, null)
  const uploaded = await uploadDocx(client, settings, rec, doc)
  const content = `实验指南整理与学习报告\n\n本报告依据平台《${rec.lab_name}》实验指南的步骤整理，用于记录学习过程；不代表已在虚拟机中独立执行全部命令。`
  const { reportId } = await registerAndSubmitReport(client, rec, uploaded, content)
  const { progress, courseProgress } = await pollProgress(client, rec)
  return { mode: 'guide', executed: false, total, guideSteps: steps.length, savedSteps, reportId, bytes: uploaded.bytes, progress, courseProgress, seconds: Math.round((Date.now() - startedAt) / 1000) }
}

export async function solveRealVm(client, settings, rec, model, startedAt) {
  const { steps, total } = await fetchGuideSteps(client, rec)
  const terminal = await client.terminalConnection(rec)
  const guideText = guideTextForModel(steps)
  const maxRounds = Math.min(5, Math.max(0, Number(settings.maxFixRounds) || 0))
  let plan = await generateVmPlan(model, { rec, guideText, attempt: 1 })
  if (!guideText.trim()) throw new Error('指南正文为空，无法让模型安全拟定真实命令')
  let attempts = 1
  let results = []
  let lastPlan = plan
  while (true) {
    const commands = plan.map((s) => ({ ...s, timeoutSec: Math.min(s.timeoutSec || settings.vmStepTimeoutSec || 60, Math.max(5, settings.vmStepTimeoutSec || 60)) }))
    lastPlan = plan
    const worker = await runWorker('terminal_commands', {
      wsUrl: terminal.wsUrl, cookie: client.cookie, commands,
    }, settings)
    results = worker.results || []
    const failed = results.filter((r) => Number(r.exitStatus) !== 0 || r.timedOut)
    const incomplete = results.length < commands.length
    if (!failed.length && !incomplete) break
    if (attempts > maxRounds) break
    plan = await generateVmPlan(model, {
      rec, guideText, attempt: attempts + 1,
      previousResults: {
        summary: { attempted: attempts, commandsRun: results.length, failed: failed.length },
        previousPlan: lastPlan.map((s) => ({ title: s.title, command: s.command })),
        results: results.map((r) => ({ title: r.title, command: r.command, exitStatus: r.exitStatus, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr })),
      },
    })
    attempts++
  }
  const failed = results.filter((r) => Number(r.exitStatus) !== 0 || r.timedOut)
  const incomplete = results.length < lastPlan.length
  if (failed.length || incomplete) {
    const first = failed[0]
    const detail = first ? `；首个失败步骤 ${first.title || first.index + 1}：exit=${first.exitStatus}${first.timedOut ? '（超时）' : ''}${first.stderr ? `，${String(first.stderr).slice(0, 240)}` : ''}` : ''
    throw new Error(`真实 VM 命令未全部成功（记录 ${results.length}/${lastPlan.length} 条，失败 ${failed.length} 条，${attempts} 轮计划）${detail}；未提交失败结果或虚假报告`)
  }
  let savedSteps = 0
  for (let current = 1; current <= total; current++) {
    const saved = await client.request(`${client.base}/my-labs/v1/save-lab-progress`, {
      method: 'POST', body: { lab_id: rec.lab_id, lab_from: 'official', total, current_item: current }, noThrow: true,
    })
    if (saved.status?.code === 200) savedSteps++
    await sleep(200)
  }
  const commandsSucceeded = results.filter((r) => Number(r.exitStatus) === 0).length
  const commandsFailed = results.length - commandsSucceeded
  const run = { executed: true, transport: terminal.transport, attempts, commands: results }
  const doc = buildGuideDocx({ ...rec, steps, total }, steps, total, run)
  const uploaded = await uploadDocx(client, settings, rec, doc)
  const content = `实验指南与 VM 实际执行记录\n\n通过 Dolphin 浏览器终端的平台 WebSocket 网关在隔离实验机真实 bash 中执行了模型依据指南拟定的命令：记录 ${results.length} 条，成功 ${commandsSucceeded} 条，失败/超时 ${commandsFailed} 条，共 ${attempts} 轮计划。详情及真实退出码/输出见附件。平台报告流程进度不等同于技能评测分数。`
  const { reportId } = await registerAndSubmitReport(client, rec, uploaded, content)
  const { progress, courseProgress } = await pollProgress(client, rec)
  return {
    mode: 'vm', executed: true, transport: terminal.transport, total, guideSteps: steps.length, savedSteps, attempts, reportId, bytes: uploaded.bytes,
    commandCount: results.length, commandsSucceeded, commandsFailed, progress, courseProgress,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    results: results.map((r) => ({ title: r.title, exitStatus: r.exitStatus, timedOut: r.timedOut, seconds: r.seconds })),
  }
}

async function solveNotebookLab(client, settings, rec, data, model, startedAt, logger) {
  let notebook = data.jupyter_content.content
  if (typeof notebook === 'string') notebook = JSON.parse(notebook)
  const third = data.third_url
  const pathname = third.split('/notebooks/')[1].split(/[?#]/)[0]
  const host = new URL(third).origin
  const generationMode = String(settings.generationMode || 'auto')
  if (!['auto', 'model', 'examples'].includes(generationMode)) throw new Error(`未知 generationMode: ${generationMode}`)
  if (generationMode === 'model' && !model) throw new Error('generationMode=model 需要配置模型 API Key / 模型名')
  const useModel = Boolean(model) && generationMode !== 'examples'
  const placeholders = placeholderCells(notebook)
  let generated = []
  let filled = []
  let fallbackExamples = false
  if (placeholders.length) {
    if (useModel) {
      for (const index of placeholders) {
        logger(`dilabs: model generating cell ${index} for ${rec.lab_no}`)
        const code = await generateCellCode(model, {
          rec, notebook, index,
          instruction: '这是待补全的教材练习单元（可能是空白、含“请在这里填写”或“请输入代码”）。请根据上下文编写完整的可执行解答代码，而不是只返回占位符或解释。',
        })
        notebook.cells[index].source = sourceLines(code)
        notebook.cells[index].outputs = []
        notebook.cells[index].execution_count = null
        generated.push({ index, chars: code.length })
      }
    } else {
      fallbackExamples = true
      filled = autofillNotebook(notebook)
      if (generationMode === 'model') throw new Error('没有可用模型配置')
    }
  }
  const remaining = placeholderCells(notebook)
  if (remaining.length) {
    if (useModel || generationMode === 'model') throw new Error(`模型补写后仍有 ${remaining.length} 个待填单元: ${remaining.join(', ')}`)
    throw new Error(`仍有 ${remaining.length} 个待填单元没有教材示例可填充: ${remaining.join(', ')}；请配置模型重试`)
  }
  await saveNotebook(client, host, pathname, notebook)
  const execute = async (onlyCells = null) => {
    const result = await runWorker('execute_notebook', {
      host, path: pathname, cookie: client.cookie, notebook, timeoutSec: Math.max(5, Number(settings.jupyterTimeoutSec) || 120), onlyCells,
    }, settings)
    notebook = result.notebook
    await saveNotebook(client, host, pathname, notebook)
    return result.counts
  }
  let counts = await execute(null)
  let attempts = 1
  let repairedRounds = 0
  const maxRounds = Math.min(5, Math.max(0, Number(settings.maxFixRounds) || 0))
  while (counts.failed_count > 0 && model && repairedRounds < maxRounds) {
    const failed = failedCellIndices(notebook)
    if (!failed.length) break
    repairedRounds++
    for (const index of failed) {
      const previousOutput = formatCellError(notebook.cells[index]) || '执行失败（无详细输出）'
      logger(`dilabs: model repairing cell ${index} for ${rec.lab_no}, round ${repairedRounds}`)
      const code = await generateCellCode(model, {
        rec, notebook, index, previousOutput,
        instruction: '上次执行这个单元失败。请根据真实错误输出修正完整 Python 单元代码，保持必要的上下文变量/函数可用。',
      })
      notebook.cells[index].source = sourceLines(code)
      notebook.cells[index].outputs = []
      notebook.cells[index].execution_count = null
    }
    attempts++
    counts = await execute(failed)
  }
  // 只提交真实跑通的 Notebook；把带失败/未执行单元的计数包装成“已提交”会掩盖问题。
  if (Number(counts.failed_count) > 0 || Number(counts.unexecute_count) > 0) {
    const message = `Notebook 执行未全部成功：成功 ${counts.success_count}/${counts.total_count}，失败 ${counts.failed_count}，未执行 ${counts.unexecute_count}；未向平台提交失败结果`
    if (useModel) {
      const lastErrors = failedCellIndices(notebook)
        .slice(0, 3)
        .map((i) => `单元 ${i}: ${formatCellError(notebook.cells[i]) || '无详细错误'}`)
        .join(' | ')
      throw new Error(`${message}${lastErrors ? `。${lastErrors.slice(0, 700)}` : ''}`)
    }
    throw new Error(`${message}。未配置可用模型，无法继续按错误修复`)
  }
  const countsForPlatform = {
    total_count: counts.total_count, failed_count: counts.failed_count,
    unexecute_count: counts.unexecute_count, success_count: counts.success_count, have_practice: false,
  }
  await client.request(`${client.base}/report/api/lab_report/create/v2`, {
    method: 'POST',
    body: { lab_no: rec.lab_no, course_id: rec.course_id, lab_from: 'official', course_from: 'official', attach: [], content: '', report_template_id: 0 },
  })
  const submitted = await client.request(`${client.base}/jupyter-api/v1/lab_report/lab_no/${encodeURIComponent(rec.lab_no)}`, {
    method: 'POST',
    body: {
      lab_no: rec.lab_no, course_id: rec.course_id, lab_from: 'official', course_from: 'official',
      report_template_id: 0, submit_ipynb: 'submit', report_ipynb_to_pdf: false, lab_data: countsForPlatform,
    },
  })
  const progress = await progressFor(client, rec.course_id, rec.training_camp_id)
  return {
    mode: 'executed-notebook', labNo: rec.lab_no, generated, filled, fallbackExamples, attempts, repairedRounds,
    counts: countsForPlatform, submittedStatus: submitted.status?.code ?? null,
    progress: progress.byId.get(rec.lab_id) ?? null, seconds: Math.round((Date.now() - startedAt) / 1000),
  }
}

async function progressFor(client, courseId, trainingCampId) {
  const d = await client.progress(courseId, trainingCampId)
  const byId = new Map((d.labs_progress_list || []).map((x) => [Number(x.lab_id), Number(x.lab_progress) || 0]))
  return { courseProgress: d.course_progress, byId }
}

/**
 * 未固定 trainingCampId 时，从账号接口读取当前进行中的实训营。
 * 一个账号可能同时属于多个实训营，因此返回列表而不是假定全局只有一个。
 */
export async function resolveTrainingCamps(client, settings) {
  const configured = Number(settings.trainingCampId) || 0
  if (configured > 0) return [{ id: configured, name: '' }]
  const response = await client.request(`${client.base}/home/v1/get-training-camp`)
  const list = response.data?.camp_message_list
  if (!Array.isArray(list)) throw new Error('平台账号接口缺少 camp_message_list，无法自动发现实训营')
  const usable = list.filter((x) => x && Number(x.id) > 0 && !x.expired)
  const active = usable.filter((x) => String(x.status || '').toLowerCase() === 'toward')
  const chosen = active.length ? active : usable
  if (!chosen.length) throw new Error('当前账号没有进行中的实训营；请检查 Cookie，或在配置中显式指定 trainingCampId')
  return chosen.map((x) => ({
    id: Number(x.id),
    name: String(x.name || x.zhuti || x.organizations_name || `实训营 ${x.id}`),
  }))
}

/** 从当前账号可见的实训营动态发现课程，再读取每门课程的实验元数据与进度。 */
export async function discoverProgress(client, settings, courseIds = []) {
  const camps = await resolveTrainingCamps(client, settings)
  const rows = []
  const wanted = new Set(courseIds.map(Number).filter(Number.isFinite))
  for (const camp of camps) {
    const catalogResponse = await client.request(`${client.base}/home/v1/get-training-camp-labs/id/${encodeURIComponent(camp.id)}`)
    const catalog = catalogResponse.data || {}
    let messages = catalog.train_camp_courses_messages || []
    if (typeof messages === 'string') messages = JSON.parse(messages)
    if (!Array.isArray(messages)) throw new Error('平台课程目录响应缺少 train_camp_courses_messages')
    const selected = messages.filter((c) => !wanted.size || wanted.has(Number(c.course_id ?? c.id)))
    for (const c of selected) {
      const courseId = Number(c.course_id ?? c.id)
      const d = await client.progress(courseId, camp.id)
      const info = d.course_info || {}
      const progressById = new Map((d.labs_progress_list || []).map((x) => [Number(x.lab_id), Number(x.lab_progress) || 0]))
      const labs = (d.labs_list || []).map((x) => ({
        id: Number(x.lab_id), labNo: x.lab_no, name: x.lab_name,
        toolType: Number(x.tool_type), status: x.status, progress: progressById.get(Number(x.lab_id)) ?? 0,
      }))
      rows.push({
        id: courseId, name: info.course_name || c.course_name || c.name || `课程 ${courseId}`,
        trainingCampId: camp.id, trainingCampName: camp.name,
        courseProgress: d.course_progress ?? null, labs,
      })
    }
  }
  if (!rows.length) throw new Error('当前账号没有发现匹配的课程（Cookie 可能已过期或课程不在账号可见范围）')
  return rows
}

export function progressText(rows) {
  const lines = rows.map((r) => {
    const done = r.labs.filter((x) => x.progress === 100).length
    const mark = r.courseProgress === 100 ? '✅' : '⏳'
    const camp = r.trainingCampId ? ` [营 ${r.trainingCampName || r.trainingCampId}]` : ''
    return `${mark}${camp} ${r.id} ${r.name}: ${done}/${r.labs.length} (${r.courseProgress ?? '?'}%)`
  })
  const labs = rows.flatMap((r) => r.labs)
  const totalDone = labs.filter((x) => x.progress === 100).length
  lines.push(`合计 ${totalDone}/${labs.length} 道；这是平台显示的报告/流程进度，不等同于代码执行成功或技能评测通过。dsh-dilabs v0.6.0`)
  return lines.join('\n')
}

async function listProgress(client, settings, courseIds = []) {
  return discoverProgress(client, settings, courseIds)
}

const PROGRESS_SCHEMA = {
  type: 'object',
  properties: {
    courseId: { type: 'number', description: '只查询一门课程的 id，例如 241；省略查询当前账号可见的全部课程。' },
  },
  additionalProperties: false,
}

const SOLVE_SCHEMA = {
  type: 'object',
  properties: {
    labNo: { type: 'string', description: '只处理一道实验，例如 DSUC001-012_1072_demo_1673 或 kafka001-001；省略处理当前所有未完成的实验。' },
    courseId: { type: 'number', description: '限定课程 id；省略当前账号可见的全部课程。' },
    maxLabs: { type: 'number', description: '本次最多处理几道实验，默认 1；0 表示不限。' },
  },
  additionalProperties: false,
}

const ASSESSMENTS_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const QUIZ_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['exam', 'homework'], description: '考试填 exam，作业填 homework。' },
    id: { type: 'number', description: '考试/作业 id，使用 dilabs_assessments 返回的 id。' },
    submit: { type: 'boolean', description: '是否在缓存完答案后提交；默认 true。' },
    maxAttempts: { type: 'number', description: '模型输出的格式校验重试次数，默认 2，最大 4。' },
  },
  required: ['kind', 'id'],
  additionalProperties: false,
}

function assessmentSummary(kind, row) {
  const id = row.exam_id ?? row.examination_id ?? row.id
  return {
    kind, id: Number(id), title: String(row.title ?? row.exam_name ?? row.homework_name ?? row.name ?? `未命名${kind === 'exam' ? '考试' : '作业'}`),
    status: row.status ?? null, isFinish: row.is_finish ?? row.finish ?? null,
    startTime: row.start_time ?? null, endTime: row.end_time ?? null,
  }
}

export function formatAssessmentReport(rows, errors) {
  const lines = rows.map((r) => `${r.kind === 'exam' ? '考试' : '作业'} #${r.id} ${r.title}（状态 ${r.status ?? '未知'}${r.endTime ? `，截止 ${r.endTime}` : ''}）`)
  if (rows.length) lines.unshift(`共发现 ${rows.length} 项。`)
  if (errors.length) lines.push(`列表读取失败：${errors.join('；')}`)
  if (!rows.length && errors.length) lines.push('由于列表读取失败，不能判断账号没有考试或作业。请先修复会话/网络后重试。')
  else if (!rows.length) lines.push('当前账号返回的考试与作业列表均为空；这只描述本账号可见范围。')
  return lines.join('\n')
}

export function apply(ctx, config) {
  const settings = config || {}
  const timeoutMs = Math.max(1, settings.timeoutSec || 180) * 1000 * 45
  const logger = ctx.logger ? (message) => ctx.logger.info(message) : () => {}

  ctx.effect(() => ctx.tools.register({
    name: 'dilabs_progress',
    description: '查询当前海豚实验室账号可见课程与实验进度。只读，不提交任何内容。',
    parameters: PROGRESS_SCHEMA,
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: value.text }] },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const cookie = await resolveCookie(settings)
      if (!cookie) throw new Error('dilabs_progress: Cookie 为空')
      const rows = await listProgress(makeClient(settings, cookie), settings, args.courseId ? [args.courseId] : [])
      return { text: progressText(rows), rows }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'dilabs_solve',
    description: '处理海豚账号当前未完成实验（支持按课程/实验筛选、最多处理数）。Notebook 通过真实 Jupyter kernel 执行，可用用户自带 OpenAI-compatible 模型生成/修正代码并按真实错误重试，再提交真实 lab_data；命令行在有模型且启用 vmExecution 时经 Dolphin 浏览器终端的平台 WebSocket 网关在真实隔离实验机 bash 中执行模型计划，记录真实退出码/输出到 DOCX，失败记录不提交；否则按平台指南整理如实标注的学习报告。未配置模型时 Notebook 回退教材示例；所有结果均回报实际失败数/进度，不保证评测通过。',
    parameters: SOLVE_SCHEMA,
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: value.text }] },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args) {
      const cookie = await resolveCookie(settings)
      if (!cookie) throw new Error('dilabs_solve: Cookie 为空')
      const client = makeClient(settings, cookie)
      const rows = await listProgress(client, settings, args.courseId ? [args.courseId] : [])
      let candidates = rows.flatMap((course) => course.labs.map((lab) => ({
        course_id: course.id, course_name: course.name, lab_id: lab.id, lab_no: lab.labNo, lab_name: lab.name,
        tool_type: lab.toolType, lab_progress: lab.progress,
        training_camp_id: course.trainingCampId, training_camp_name: course.trainingCampName,
      })))
      if (args.labNo) candidates = candidates.filter((x) => x.lab_no === args.labNo)
      else candidates = candidates.filter((x) => x.lab_progress !== 100 && (x.tool_type === 2 || x.tool_type === 1))
      const limit = args.maxLabs === undefined ? 1 : Math.max(0, Number(args.maxLabs) || 0)
      if (limit) candidates = candidates.slice(0, limit)
      if (!candidates.length) return { text: '没有符合条件的未完成实验。', items: [] }
      const modelConfig = await resolveModelConfig(settings)
      const model = makeModel(modelConfig)
      const items = []
      const lines = []
      for (const rec of candidates) {
        const start = Date.now()
        let active = false
        try {
          lines.push(`▶ ${rec.course_id} ${rec.lab_no} ${rec.lab_name}`)
          logger(`dilabs: start ${rec.lab_no}`)
          if (rec.tool_type === 1) {
            await client.startGuide(rec)
            active = true
            if (settings.vmExecution !== false && model) {
              const outcome = await solveRealVm(client, settings, rec, model, start)
              items.push({ labNo: rec.lab_no, toolType: 1, output: outcome })
              const mark = outcome.commandsFailed === 0 ? '✅' : '⚠️'
              lines.push(`  ${mark} 已在隔离实验机执行 ${outcome.commandCount} 条命令（成功 ${outcome.commandsSucceeded}，失败/超时 ${outcome.commandsFailed}，计划 ${outcome.attempts} 轮），提交 DOCX 报告 ${outcome.reportId}；平台实验进度 ${outcome.progress}%，${outcome.seconds}s`)
              continue
            }
            const outcome = await solveGuideLab(client, settings, rec)
            items.push({ labNo: rec.lab_no, toolType: 1, output: outcome })
            const reason = !model ? '未配置模型' : 'vmExecution=false'
            const mark = outcome.progress === 100 ? '✅' : '⚠️'
            lines.push(`  ${mark} ${reason}：未在 VM 中执行命令；依据指南生成并提交如实标注的学习报告（${outcome.guideSteps} 步，DOCX ${outcome.bytes} 字节，报告 ${outcome.reportId}）；平台实验进度 ${outcome.progress}%，${outcome.seconds}s`)
            continue
          }
          const data = await client.startLab(rec)
          active = true
          const outcome = await solveNotebookLab(client, settings, rec, data, model, start, logger)
          items.push({ labNo: rec.lab_no, toolType: 2, output: outcome })
          const c = outcome.counts
          const mark = outcome.progress === 100 ? '✅' : '⚠️'
          const modelInfo = outcome.generated.length ? `模型补写 ${outcome.generated.length} 格` : outcome.filled.length ? '教材示例填充' : '未重写（仍可能有待修复错误）'
          lines.push(`  ${mark} 真实执行并提交：成功 ${c.success_count}/${c.total_count}，失败 ${c.failed_count}，未执行 ${c.unexecute_count}；${modelInfo}，修复 ${outcome.repairedRounds} 轮，status=${outcome.submittedStatus}；平台实验进度 ${outcome.progress}%，${outcome.seconds}s`)
        } catch (error) {
          const message = String(error?.message || error)
          items.push({ labNo: rec.lab_no, toolType: rec.tool_type, error: message })
          lines.push(`  ❌ ${message}`)
          logger(`dilabs: failed ${rec.lab_no}: ${message}`)
        } finally {
          if (active) await client.closeLab(rec)
          await sleep(1500)
        }
      }
      lines.push('说明：Notebook 通过真实 kernel 执行并回报成功/失败/未执行计数；命令行仅在配置模型且启用 vmExecution 时经 Dolphin 浏览器终端的平台 WebSocket 网关真实执行，否则提交明确标注未执行命令的指南学习报告。平台流程进度均不等同于技能评测通过。')
      return { text: lines.join('\n'), items }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'dilabs_assessments',
    description: '只读列出当前海豚账号可见的考试和作业（含 id、标题、时间、状态）。若无条目，也说明当前课程实验之外没有可作答的考试/作业。不会开始考试、保存或提交答案。',
    parameters: ASSESSMENTS_SCHEMA,
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: value.text }] },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    async execute() {
      const cookie = await resolveCookie(settings)
      if (!cookie) throw new Error('dilabs_assessments: Cookie 为空')
      const api = createQuizApi({ baseUrl: settings.baseUrl, cookie, timeoutMs: Math.max(5, Number(settings.timeoutSec) || 180) * 1000 })
      const rows = []
      const errors = []
      for (const [kind, method] of [['exam', 'listExams'], ['homework', 'listHomeworks']]) {
        try { for (const row of await api[method]()) rows.push(assessmentSummary(kind, row)) }
        catch (error) { errors.push(`${kind}: ${error.message}`) }
      }
      return { text: formatAssessmentReport(rows, errors), rows, errors }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'dilabs_answer_quiz',
    description: '自动作答本人海豚账号的一项选择题考试/作业：用 BYOK 模型根据题干与可选项给出单选/多选/判断答案，逐题缓存后提交并回读成绩。仅支持全部由 1/2/3 型选择题组成的试卷；含编程/填空/简答等题型时在修改任何答案前拒绝，不会猜测。需要先在 dilabs_assessments 中取得 kind 和 id。',
    parameters: QUIZ_SCHEMA,
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: value.text }] },
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(args) {
      const cookie = await resolveCookie(settings)
      if (!cookie) throw new Error('dilabs_answer_quiz: Cookie 为空')
      const modelConfig = await resolveModelConfig(settings)
      if (!modelConfig) throw new Error('dilabs_answer_quiz 需要 BYOK 模型配置；未修改或提交任何答案')
      const api = createQuizApi({ baseUrl: settings.baseUrl, cookie, timeoutMs: Math.max(5, Number(settings.timeoutSec) || 180) * 1000 })
      const outcome = await answerAssessment({
        api, kind: args.kind, id: args.id, model: makeModel(modelConfig), submit: args.submit !== false,
        maxAttempts: Math.min(4, Math.max(1, Math.floor(Number(args.maxAttempts) || 2))), logger,
      })
      const choiceSummary = outcome.cached.map((x) => `第${x.number}题[${x.values.join(',')}]`).join(' ')
      const lines = [
        `▶ ${args.kind === 'exam' ? '考试' : '作业'} #${outcome.id} ${outcome.title}`,
        `已缓存 ${outcome.cached.length}/${outcome.total} 个选择题答案：${choiceSummary}`,
      ]
      if (outcome.submitted) {
        lines.push(`提交接口 status=${outcome.submittedStatus}；成绩回读：${outcome.score?.error ? `暂不可读（${outcome.score.error}），请用平台页面确认` : JSON.stringify(outcome.score?.fields || {})}`)
      } else lines.push('已按要求仅缓存，尚未提交。')
      lines.push('说明：答案由模型生成，不保证全对；平台不允许自动提交或成绩未发布时请以平台页面为准。')
      return { text: lines.join('\n'), outcome }
    },
  }))
}
