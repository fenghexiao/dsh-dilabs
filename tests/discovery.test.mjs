import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { makeClient, discoverProgress } from '../index.js'

const BASE = 'https://labs.example.test'
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

function fixture({ camps, courses }) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url)
    calls.push({ path: u.pathname, query: u.searchParams, cookie: options.headers?.Cookie })
    if (u.pathname === '/home/v1/get-training-camp') return json({ status: { code: 200 }, data: { camp_message_list: camps } })
    let match = u.pathname.match(/^\/home\/v1\/get-training-camp-labs\/id\/(\d+)$/)
    if (match) return json({ status: { code: 200 }, data: { train_camp_courses_messages: courses[Number(match[1])] || [] } })
    match = u.pathname.match(/^\/school-api\/v1\/student\/course\/(\d+)\/labs-list$/)
    if (match) {
      const id = Number(match[1])
      const camp = Number(u.searchParams.get('training_camp_id'))
      const key = `${camp}:${id}`
      return json({ status: { code: 200 }, data: {
        course_info: { course_name: `课程${key}` },
        course_progress: 50,
        labs_list: [{ lab_id: id * 10, lab_no: `lab-${key}`, lab_name: `实验${key}`, tool_type: 2, status: false }],
        labs_progress_list: [{ lab_id: id * 10, lab_progress: 50 }],
      } })
    }
    return json({ status: { code: 404 } }, 404)
  }
  return { calls, fetchImpl }
}

const settings = { baseUrl: `${BASE}/`, trainingCampId: 0, timeoutSec: 10 }

// 自动发现：忽略过期营，优先 status=toward 的进行中营；课程目录甚至允许是 JSON 字符串。
{
  const { calls, fetchImpl } = fixture({
    camps: [
      { id: 500, status: 'finished', expired: false },
      { id: 111, status: 'toward', expanded: false, expired: false, zhuti: '进行中营' },
      { id: 112, status: 'toward', expired: true },
    ],
    courses: {
      111: JSON.stringify([{ course_id: 43, course_name: '旧名43' }, { course_id: 42, course_name: '旧名42' }]),
      500: [{ course_id: 99 }],
    },
  })
  const rows = await discoverProgress(makeClient(settings, 'sid=fake', { fetchImpl }), settings, [42])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 42)
  assert.equal(rows[0].name, '课程111:42')
  assert.equal(rows[0].trainingCampId, 111)
  assert.equal(rows[0].trainingCampName, '进行中营')
  assert.deepEqual(rows[0].labs[0], { id: 420, labNo: 'lab-111:42', name: '实验111:42', toolType: 2, status: false, progress: 50 })
  assert.ok(calls.every((x) => x.cookie === 'sid=fake'))
  const progressCall = calls.find((x) => x.path.endsWith('/42/labs-list'))
  assert.equal(progressCall.query.get('training_camp_id'), '111')
  assert.equal(progressCall.query.get('course_from'), 'official')
  assert.ok(!calls.some((x) => x.path.includes('/id/500/')), '不读取已结束营的目录')
}

// 同一账号可在多个进行中营；按营取出同名 id 课程并各自保留 camp。
{
  const courses = {
    111: [{ id: 42 }],
    222: [{ course_id: 42 }],
  }
  const { calls, fetchImpl } = fixture({
    camps: [{ id: 111, status: 'toward', expired: false }, { id: 222, status: 'toward', expired: false }],
    courses,
  })
  const rows = await discoverProgress(makeClient(settings, 'sid=x', { fetchImpl }), settings)
  assert.deepEqual(rows.map((x) => x.trainingCampId), [111, 222])
  assert.deepEqual(calls.filter((x) => x.path.includes('/labs-list')).map((x) => x.query.get('training_camp_id')), ['111', '222'])
}

// 显式配置营 id 时不读取账号营列表；进度请求沿用该 id。
{
  const { calls, fetchImpl } = fixture({ camps: [], courses: { 900: [{ course_id: 7 }] } })
  const fixed = { ...settings, trainingCampId: 900 }
  const rows = await discoverProgress(makeClient(fixed, 'sid=x', { fetchImpl }), fixed)
  assert.equal(rows[0].trainingCampId, 900)
  assert.ok(!calls.some((x) => x.path === '/home/v1/get-training-camp'))
  assert.equal(calls.find((x) => x.path.includes('/labs-list')).query.get('training_camp_id'), '900')
}

// 未配置营且无可用户营时给出可操作错误；没有有效营的 progress 调用必须本地拒绝而不是默认 265。
{
  const { fetchImpl } = fixture({ camps: [{ id: 112, status: 'toward', expired: true }], courses: {} })
  const client = makeClient(settings, 'sid=x', { fetchImpl })
  await assert.rejects(discoverProgress(client, settings), /没有进行中的实训营/)
  await assert.rejects(client.progress(42), /需要有效的 trainingCampId/)
}

console.log('dsh-dilabs discovery tests passed (auto/fixed/multi-camp/expired)')

// 安装包自己的默认值也不能把其他账号固定到当前学校的 265 营。
const bundledPatch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
assert.match(bundledPatch, /^\s+trainingCampId:\s*0\s*$/m)

// 浏览器终端的网关地址来自平台域名配置；使用官方同款查询参数，不回退到私网 SSH。
{
  const calls = []
  const client = makeClient(settings, 'sid=terminal', {
    fetchImpl: async (url, options = {}) => {
      calls.push({ url: new URL(url), options })
      return json({ status: { code: 200 }, data: { config: { third_url: {
        engineering_tws_domain: 'labs.example.test', engineering_tws: 'wss',
      } } } })
    },
  })
  const terminal = await client.terminalConnection({ lab_no: 'Crawler_006', course_id: 552, training_camp_id: 265 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.pathname, '/user-home/v1/domain_config')
  assert.equal(calls[0].options.headers.Cookie, 'sid=terminal')
  const ws = new URL(terminal.wsUrl)
  assert.equal(ws.protocol, 'wss:')
  assert.equal(ws.host, 'labs.example.test')
  assert.equal(ws.pathname, '/ws/terminal/')
  assert.equal(ws.searchParams.get('lab_no'), 'Crawler_006')
  assert.equal(ws.searchParams.get('lab_from'), 'official')
  assert.equal(ws.searchParams.get('binary'), '1')
  assert.equal(ws.searchParams.get('cols'), '120')
  assert.equal(ws.searchParams.get('rows'), '30')
  assert.equal(terminal.transport, 'dolphin-terminal')
}
{
  const client = makeClient(settings, 'sid=terminal', {
    fetchImpl: async () => json({ status: { code: 200 }, data: { config: {} } }),
  })
  await assert.rejects(client.terminalConnection({ lab_no: 'x' }), /未返回浏览器终端地址/)
}
console.log('dsh-dilabs terminal gateway configuration tests passed')
