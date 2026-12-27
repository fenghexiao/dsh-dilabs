/** Runs the Python sidecar. Credentials travel via stdin, never argv or temp files. */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER = path.join(HERE, '..', 'worker.py')

export function runWorker(mode, payload, settings = {}) {
  const python = String(settings.pythonExecutable || 'python').trim() || 'python'
  const timeoutSec = Math.max(10, Number(settings.workerTimeoutSec) || 1800)
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(python, [WORKER, mode], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(reject, new Error(`Python worker ${mode} 超时（${timeoutSec}s）`))
    }, timeoutSec * 1000)
    child.on('error', (error) => finish(reject, new Error(`无法启动 Python worker（${python}）: ${error.message}`)))
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > 8_000_000) { try { child.kill() } catch { /* ignore */ } finish(reject, new Error('Python worker 输出过大')) } })
    child.stderr.on('data', (chunk) => { stderr += chunk; if (stderr.length > 300_000) stderr = stderr.slice(-300_000) })
    child.on('close', (code) => {
      let result = null
      try { result = JSON.parse(stdout || 'null') } catch { /* handled below */ }
      if (result?.ok) return finish(resolve, result)
      const detail = result?.error || stderr.trim().slice(-1800) || `exit ${code}`
      finish(reject, new Error(detail))
    })
    child.stdin.on('error', () => { /* child may close early; close handler reports */ })
    child.stdin.end(JSON.stringify(payload))
  })
}
