import assert from 'node:assert/strict'
import {
  autofillNotebook, buildGuideDocx, stripGuideHtml, isPlaceholderSource,
  placeholderCells, failedCellIndices, progressText, formatAssessmentReport,
} from '../index.js'

assert.equal(stripGuideHtml('<p>第一步&nbsp;安装<script>alert(1)</script></p><p>Hello &amp; 世界</p>'), '第一步 安装\nHello & 世界')

const notebook = { cells: [
  { cell_type: 'markdown', source: ['说明\n', '```python\n', 'print("ok")\n', '```\n'] },
  { cell_type: 'code', source: ['# 请在这里填写代码\n'] },
  { cell_type: 'markdown', source: ['普通说明'] },
  { cell_type: 'code', source: ['# 请在这里填写代码\n'] },
] }
// 教材示例会沿用到后续空白练习格，直到出现新的 Python 示例块。
assert.deepEqual(autofillNotebook(notebook), [1, 3])
assert.equal(notebook.cells[1].source.join(''), 'print("ok")')
assert.equal(notebook.cells[3].source.join(''), 'print("ok")')

const docx = buildGuideDocx(
  { course_id: 241, course_name: '大数据', lab_id: 1421, lab_no: 'kafka001-001', lab_name: 'Kafka 基础' },
  [{ title: '步骤一 & 安装', content: '<p>启动服务<br>验证结果</p>' }],
  1,
)
assert.equal(docx.subarray(0, 4).toString('hex'), '504b0304', 'DOCX 应为 ZIP')
assert.ok(docx.includes(Buffer.from('word/document.xml')), '包含 Word 文档主体')
assert.ok(docx.includes(Buffer.from('Kafka 基础')), '保留 UTF-8 中文')
assert.ok(docx.includes(Buffer.from('未在虚拟机中独立执行全部命令')), '保留如实声明')
assert.ok(docx.length > 1500)

const run = {
  executed: true, attempts: 2,
  commands: [
    { title: '启动服务', command: 'echo started && start-service', exitStatus: 0, stdout: 'started\n', stderr: '', seconds: 1.2, streamsMerged: true },
    { title: '验证', command: 'exit 3', exitStatus: 3, stdout: '', stderr: '检查失败\n', seconds: 0.1 },
  ],
}
const realDocx = buildGuideDocx(
  { course_id: 241, course_name: '大数据', lab_id: 1421, lab_no: 'kafka001-001', lab_name: 'Kafka 真实执行' },
  [{ title: '步骤一', content: '<p>指南正文</p>' }], 1, run,
)
assert.ok(realDocx.includes(Buffer.from('VM 实际执行记录')), '真实执行报告标题')
assert.ok(realDocx.includes(Buffer.from('exit 3')), '包含真实命令')
assert.ok(realDocx.includes(Buffer.from('退出码 3')), '保留真实非零退出码')
assert.ok(realDocx.includes(Buffer.from('检查失败')), '包含 stderr')
assert.ok(realDocx.includes(Buffer.from('记录命令 2 条')), '保留执行数量')
assert.ok(realDocx.includes(Buffer.from('stdout+stderr 合并')), '交互终端如实标注合并输出')

assert.equal(isPlaceholderSource(['# 请输入代码\n']), true)
assert.equal(isPlaceholderSource(['x = 1\n']), false)
assert.deepEqual(placeholderCells(notebook), [], '示例填充后不再有待填格')
assert.deepEqual(placeholderCells({ cells: [{ cell_type: 'code', source: ['# 请在这里填写\n'] }] }), [0])
const broken = { cells: [
  { cell_type: 'code', source: ['1/0\n'], execution_count: 2, outputs: [{ output_type: 'error', ename: 'ZeroDivisionError', evalue: 'x', traceback: [] }] },
] }
assert.deepEqual(failedCellIndices(broken), [0])
assert.match(progressText([{ id: 999, name: '示例课', courseProgress: 100, labs: [{ progress: 100 }] }]), /合计 1\/1 道/)
assert.match(formatAssessmentReport([], ['exam: GET → 10000']), /不能判断账号没有考试或作业/)
assert.doesNotMatch(formatAssessmentReport([], []), /不能判断/)
assert.match(formatAssessmentReport([], []), /列表均为空/)
assert.match(formatAssessmentReport([{ kind: 'homework', id: 7, title: '练习', status: 0 }], []), /^共发现 1 项。\n作业 #7 练习/)
console.log(`dsh-dilabs smoke tests passed (${docx.length} byte DOCX)`)
