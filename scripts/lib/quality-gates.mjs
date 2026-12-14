/** Shared quality-gate helpers for compile and ship. */
import path from 'node:path';

export function qaPassValue(executed, passed) {
  return executed ? Boolean(passed) : null;
}

export function pythonThreadEnv(env = process.env) {
  return {
    ...env,
    OPENBLAS_NUM_THREADS: env.OPENBLAS_NUM_THREADS || '1',
    OMP_NUM_THREADS: env.OMP_NUM_THREADS || '1',
    MKL_NUM_THREADS: env.MKL_NUM_THREADS || '1',
    NUMEXPR_NUM_THREADS: env.NUMEXPR_NUM_THREADS || '1',
  };
}

export function runTasteGate({ root, specPath, outDir, strict = false, spawnSync }) {
  const args = [
    path.join(root, 'scripts', 'taste.mjs'), specPath, '--root', root,
    '--out', outDir,
    ...(strict ? ['--strict'] : []),
  ];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
  return result.status ?? 2;
}
