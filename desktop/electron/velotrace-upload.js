// Follow VeloTrace's activity_upload receipt. Replaying a key retrieves the same import job.
const { L } = require('./lang')
const crypto = require('node:crypto')
const path = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')

const FAILURE_REASONS = {
  invalid_file: () => L('FIT 文件无效', 'The FIT file is invalid'),
  unsupported_format: () => L('不支持的文件格式', 'Unsupported file format'),
  no_activities_found: () => L('文件中没有可导入的活动', 'The file contains no activity to import'),
  processing_failed: () => L('处理活动失败', 'The activity could not be processed'),
  provider_unavailable: () => L('导入服务暂不可用', 'The import service is unavailable'),
}

async function sendFitFile({ fetch, url, accessToken, filename, bytes, retryOf, timeoutMs = 300000, intervalMs = 2000 }) {
  const hash = crypto.createHash('sha256').update(bytes)
  if (retryOf) hash.update('\0').update(retryOf)
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  const options = { redirect: 'manual', credentials: 'omit' }
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: 'application/vnd.ant.fit' }), path.basename(filename).replace(/[^\w.-]/g, '_'))
  let job
  try {
    const response = await fetch(`${url}/api/v1/activities/upload`, {
      ...options, method: 'POST', headers: { ...headers, 'Idempotency-Key': `velorealm-${hash.digest('hex').slice(0, 32)}` },
      body: form, signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return { ok: false, error: L(`VeloTrace 上传返回 HTTP ${response.status}`, `VeloTrace upload returned HTTP ${response.status}`) }
    job = await response.json()
  } catch {
    return { ok: false, pending: true, error: L('未能确认上传回执。再次同步可查询同一次上传。', 'The upload receipt could not be confirmed. Sync again to check the same upload.') }
  }
  const jobId = job?.id
  if (typeof jobId !== 'string' || !jobId) {
    return { ok: false, pending: true, error: L('上传回执缺少任务编号，导入结果待确认', 'The upload receipt has no job ID; the import result is unconfirmed') }
  }
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (job?.id !== jobId || job.kind !== 'activity_upload') {
      return { ok: false, pending: true, error: L('VeloTrace 返回了不匹配的任务回执，导入结果待确认', 'VeloTrace returned a mismatched job receipt; the import result is unconfirmed') }
    }
    if (job.status === 'succeeded') {
      if (!Array.isArray(job.activity_ids) || !job.activity_ids.length) {
        return { ok: false, error: L('导入任务已结束，但没有返回骑行活动', 'The import job finished but returned no ride') }
      }
      return { ok: true, jobId, activityIds: job.activity_ids }
    }
    if (job.status === 'failed') {
      return { ok: false, failedJobId: jobId, error: FAILURE_REASONS[job.error_code]?.() || L('VeloTrace 导入任务失败', 'The VeloTrace import job failed') }
    }
    if (job.status !== 'queued' && job.status !== 'running') {
      return { ok: false, pending: true, error: L('VeloTrace 返回了未知任务状态，导入结果待确认', 'VeloTrace returned an unknown job status; the import result is unconfirmed') }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await sleep(Math.min(intervalMs, remaining))
    if (Date.now() >= deadline) break
    try {
      const response = await fetch(`${url}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
        ...options, headers, signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline - Date.now()))),
      })
      if (response.status === 429 || response.status >= 500) continue
      if (!response.ok) {
        return { ok: false, pending: true, error: L(`导入已受理，查询状态返回 HTTP ${response.status}。可再次同步确认。`, `The import was accepted, but the status check returned HTTP ${response.status}. Sync again to confirm.`) }
      }
      job = await response.json()
    } catch {
      // The POST was accepted. Retry only the status read while the deadline permits.
    }
  }
  return { ok: false, pending: true, error: L('VeloTrace 已受理，等待结果超时。再次同步可继续确认。', 'VeloTrace accepted the upload but the result timed out. Sync again to keep checking.') }
}

module.exports = { sendFitFile }
