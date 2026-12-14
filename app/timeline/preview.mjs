/** Audible-preview policy. The existing /jobs/<id>/master.mp4 endpoint is the only audio source. */
export const SYNC_TOLERANCE_SEC = 0.12;

export function selectMasterJob(jobs, projectId) {
  return (Array.isArray(jobs) ? jobs : [])
    .filter((job) => String(job.projectId || 'default') === String(projectId || 'default'))
    .filter((job) => job.status === 'done' && (job.artifacts || []).some((item) => item.name === 'master.mp4'))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
}

export function masterUrl(job, projectId) {
  if (!job || !/^[A-Za-z0-9_-]+$/.test(String(job.id || ''))) throw new Error('无效的构建任务 id');
  return `/jobs/${encodeURIComponent(job.id)}/master.mp4?project=${encodeURIComponent(projectId || job.projectId || 'default')}`;
}

export function previewStatus({ built, dirty, draftAvailable = false, fps = 30 } = {}) {
  if (!built) return { audible: false, stale: false, message: '尚无已构建母版：当前保留无声逐帧预览。低清有声草稿 API 暂不支持，不会伪装成有声。' };
  if (dirty && !draftAvailable) return { audible: false, stale: true, message: '项目已有未构建修改：母版仍可对照播放，但不代表当前编辑；低清有声草稿暂不支持，帧预览保持无声。' };
  return { audible: true, stale: false, message: `正在播放已构建母版（含声音）· 时间轴按 ${fps}fps 同步` };
}

export function clampSeek(seconds, duration) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || !Number.isFinite(Number(duration)) || duration <= 0) return 0;
  return Math.min(Number(duration), Math.max(0, value));
}

export function frameAtTime(seconds, fps) {
  const rate = Number(fps) > 0 ? Number(fps) : 30;
  return Math.max(0, Math.round((Number(seconds) || 0) * rate));
}

export function shouldCorrectDrift(driftSeconds, seeking = false) {
  return Boolean(seeking) || Math.abs(Number(driftSeconds) || 0) > SYNC_TOLERANCE_SEC;
}

export function loopBounds(inFrame, outFrame, lastFrame) {
  return [Math.min(inFrame, outFrame), Math.max(inFrame, outFrame)].map((frame) => Math.max(0, Math.min(lastFrame, frame)));
}
