import fs from 'node:fs';
import path from 'node:path';

/** Resolve a reliable bash executable on Windows and POSIX. */
export function resolveBash(env = process.env) {
  if (env.BASH) return String(env.BASH);
  if (process.platform === 'win32') {
    const shell = String(env.SHELL || '');
    if (/\\usr\\bin\\bash\.exe$/i.test(shell)) {
      const wrapper = shell.replace(/\\usr\\bin\\bash\.exe$/i, '\\bin\\bash.exe');
      if (fs.existsSync(wrapper)) return wrapper;
    }
    const programFiles = String(env.ProgramFiles || 'C:\\Program Files');
    const candidate = path.join(programFiles, 'Git', 'bin', 'bash.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'bash';
}
