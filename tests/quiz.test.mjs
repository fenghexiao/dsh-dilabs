import assert from 'node:assert/strict'
import {
  createQuizApi, normalizePaper, choiceEligibility, buildQuizMessages,
  parseQuizAnswers, answerAssessment,
} from '../lib/quiz.js'

const rawExam = {
  data: {
    paper_info: { id: 55, title: '示例考试', attempt_version: 2 },
    topic_list: [
      { id: 101, topic_type: 1, desc: '<p>HTTP 默认端口？</p>', score: 2, options: [
        { option: 'A', describe: '80' }, { option: 'B', describe: '22' },
      ] },
      { id: 102, topic_type: 2, desc: '哪些是质数？', options: [
        { option: 'A', describe: '2' }, { option: 'B', describe: '3' }, { option: 'C', describe: '4' },
      ] },
      { id: 103, topic_type: 3, desc: '1 + 1 = 2', options: [] },
    ],
  },
}
const paper = normalizePaper('exam', rawExam)
assert.equal(paper.topics.length, 3)
assert.equal(paper.topics[0].desc, 'HTTP 默认端口？')
assert.deepEqual(choiceEligibility(paper), [])
assert.equal(paper.topics[2].options.length, 2, '判断题补全 T/F')

const unsupported = normalizePaper('homework', { data: {
  homework_info: { id: 3 }, topic_list: [
    { id: 1, topic_type: 4, desc: '填空', options: [] },
    { id: 2, topic_type: 6, desc: '编程', options: [] },
  ],
} })
assert.equal(choiceEligibility(unsupported).length, 2)
assert.deepEqual(parseQuizAnswers('```json\n{"answers":{"101":["A"],"102":["A","B"],"103":["true"]}}\n```', paper).map((x) => x.values), [
  ['A'], ['A', 'B'], ['T'],
])
assert.throws(() => parseQuizAnswers('{"answers":{"101":["C"],"102":["A"],"103":["T"]}}', paper), /不在可选项值/)
assert.throws(() => parseQuizAnswers('{"answers":{"101":["A","B"],"102":["A"],"103":["T"]}}', paper), /必须.*仅是一个选项/)
assert.throws(() => parseQuizAnswers('not json', paper), /合法/)
const messages = buildQuizMessages(paper, { feedback: 'bad shape', attempt: 2 })
assert.equal(messages.length, 2)
assert.match(messages[0].content, /STRICT JSON/)
assert.match(messages[1].content, /bad shape/)

const calls = []
const fakeFetch = async (input, init = {}) => {
  const url = new URL(String(input))
  const method = init.method || 'GET'
  let body = null
  if (init.body instanceof FormData) body = Object.fromEntries(init.body.entries())
  else if (init.body) body = JSON.parse(init.body)
  calls.push({ route: url.pathname, method, body })
  let data = {}
  if (url.pathname.includes('/exam-paper-detail/')) data = rawExam.data
  else if (url.pathname.includes('/submit_paper')) data = { ok: true }
  else if (url.pathname.includes('/paper/score/')) data = { score: 10, full_score: 10, passed: true }
  return new Response(JSON.stringify({ status: { code: 200, message: '' }, data }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })
}
const api = createQuizApi({ baseUrl: 'https://labs.example', cookie: 'test-cookie', fetchImpl: fakeFetch })
const model = { async complete() { return { content: JSON.stringify({ answers: { 101: ['A'], 102: ['A', 'B'], 103: ['T'] } }) } } }
const outcome = await answerAssessment({ api, kind: 'exam', id: 88, model })
assert.equal(outcome.cached.length, 3)
assert.equal(outcome.submittedStatus, 200)
assert.equal(outcome.score.fields.score, 10)
const caches = calls.filter((c) => c.route.endsWith('/paper/answer'))
assert.equal(caches.length, 3)
assert.deepEqual(caches[0].body, { examination_id: 88, paper_topic_relation_id: 101, student_answer: '["A"]', total_count: 3 })
assert.deepEqual(caches[1].body.student_answer, '["A","B"]')
assert.deepEqual(caches[2].body.student_answer, '["T"]')
const submit = calls.find((c) => c.route.endsWith('/submit_paper'))
assert.deepEqual(submit.body, { examination_id: '88', paper_id: '55', total_count: '3' })
assert.equal(submit.method, 'POST')

// A non-choice question must be rejected before any cache/submit network call.
const badApi = {
  getHomeworkDetail: async () => ({ data: { paper_info: { attempt_version: 1 }, topic_list: [
    { id: 4, topic_type: 1, desc: 'choice', options: [{ option: 'A' }, { option: 'B' }] },
    { id: 5, topic_type: 6, desc: 'code', options: [] },
  ] } }),
  cacheAnswer() { throw new Error('must not cache') }, submit() { throw new Error('must not submit') },
}
await assert.rejects(() => answerAssessment({ api: badApi, kind: 'homework', id: 2, model }), /暂不支持/)

// Model output uses the exact option values, not option text, and is retried once on malformed output.
let attempts = 0
const retryModel = { async complete() {
  attempts++
  return { content: attempts === 1 ? 'not json' : '{"answers":{"101":["A"],"102":["A","B"],"103":["T"]}}' }
} }
const before = calls.length
const retried = await answerAssessment({ api, kind: 'exam', id: 88, model: retryModel, submit: false })
assert.equal(attempts, 2)
assert.equal(retried.cached.length, 3)
assert.equal(retried.submitted, false)
assert.equal(calls.slice(before).some((c) => c.route.endsWith('/submit_paper')), false)
assert.equal(calls.slice(before).filter((c) => c.route.endsWith('/paper/answer')).length, 3)
console.log('dsh-dilabs quiz tests passed (exam, choice validation, fake HTTP cache/submit)')
