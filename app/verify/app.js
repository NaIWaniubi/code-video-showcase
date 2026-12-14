import { verifyAttestation } from './attestation.js';

const video = document.querySelector('#video');
const cert = document.querySelector('#cert');
const button = document.querySelector('#verify');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const verdict = document.querySelector('#verdict');

const setText = (id, value) => { document.querySelector(id).textContent = value; };
const short = (value) => value ? `${String(value).slice(0, 18)}…${String(value).slice(-8)}` : '—';

function refresh() {
  button.disabled = !(video.files[0] && cert.files[0]);
  status.textContent = button.disabled ? '等待选择两个文件' : '文件已在本地就绪，可以复核';
}

video.addEventListener('change', refresh);
cert.addEventListener('change', refresh);

button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = '正在本机计算 SHA-256…';
  result.hidden = true;
  try {
    const [videoBytes, certText] = await Promise.all([
      video.files[0].arrayBuffer(),
      cert.files[0].text(),
    ]);
    const certificate = JSON.parse(certText);
    const report = await verifyAttestation({ fileBytes: videoBytes, certificate });
    verdict.textContent = report.verdict === 'fail' ? 'FAIL · 容器或证书校验不匹配' : 'PASS WITH NOTE · 容器匹配，帧层未独立重算';
    verdict.className = `verdict ${report.verdict === 'fail' ? 'fail' : 'note'}`;
    setText('#container', `${report.container.status}\n${short(report.container.actual)}\n${report.container.actualBytes} bytes`);
    setText('#certificate', `${report.certificate.status}\n${short(report.certificate.actual)}`);
    setText('#frames', `${report.frames.status}\n${report.frames.count ?? '—'} frames\n${short(report.frames.digest)}\n${report.frames.note}`);
    setText('#toolchain', `${report.toolchain.status}\n${short(report.toolchain.fingerprint)}\n${report.toolchain.note}`);
    setText('#plan', `${report.plan.status}\n${report.plan.segments} segments\nengine ${report.plan.engineVersion ?? '—'}\n${report.plan.note}`);
    result.hidden = false;
    status.textContent = report.verdict === 'fail' ? '复核失败：查看红色层' : '容器与证书自摘要匹配；完整复核请运行 CLI';
  } catch (error) {
    verdict.textContent = 'ERROR · 无法读取文件或解析证书';
    verdict.className = 'verdict fail';
    result.hidden = false;
    status.textContent = String(error?.message || error);
  } finally {
    refresh();
  }
});
