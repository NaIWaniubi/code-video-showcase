/**
 * lib/llm/agent.mjs — Studio BYO-LLM Agent 的受控内核。
 *
 * 设计红线（不可越）：
 *   1. 默认关闭：没有配置 CVS_LLM_BASE_URL / CVS_LLM_MODEL 时 enabled=false，零外连。
 *   2. Agent 只能产出 **typed spec ops**（set/merge/delete + 白名单根字段），
 *      不能写文件、不能执行 shell、不能碰 schema/templates。
 *   3. 服务端先 apply 到 spec 的副本上并用 normalizeSpec + validateSpec 校验，
 *      只有合法候选才返回给 UI 预览；绝不静默落盘（apply 由保存链路显式完成，可撤销）。
 *   4. 密钥只从 env 读，不进入任何响应、日志或错误消息。
 */
import { normalizeSpec, validateSpec } from '../../templates/spec.mjs';
import { fitStructure } from '../../scripts/nl2spec.mjs';
import { applyOverrideOp, getAtPath, hasAtPath } from '../overrides.mjs';

export const AGENT_PROVIDERS = ['openai', 'anthropic', 'ollama'];
export const ALLOWED_ROOTS = ['meta', 'format', 'look', 'structure', 'rounds', 'opening', 'moreCard', 'flash', 'ending', 'render', 'audio'];
export const MAX_OPS = 24;

export class AgentError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.code = code;
    this.status = detail.status || (code === 'E_AGENT_DISABLED' ? 503 : 400);
    this.detail = detail;
  }
}

/** Public, secret-free configuration view. */
export function agentConfig(env = process.env) {
  const provider = String(env.CVS_LLM_PROVIDER || '').trim().toLowerCase()
    || (env.CVS_LLM_BASE_URL ? 'openai' : '');
  let baseUrl = String(env.CVS_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl && provider === 'anthropic') baseUrl = 'https://api.anthropic.com';
  if (!baseUrl && provider === 'ollama') baseUrl = 'http://127.0.0.1:11434/v1';
  const model = String(env.CVS_LLM_MODEL || '').trim();
  const apiKey = String(env.CVS_LLM_API_KEY || '').trim();
  const timeoutMs = Math.max(1000, Math.min(120000, Number(env.CVS_LLM_TIMEOUT_MS || 45000) || 45000));
  const enabled = !!(provider && baseUrl && model && AGENT_PROVIDERS.includes(provider));
  return {
    enabled,
    provider: enabled ? provider : (provider || null),
    baseUrl: enabled ? baseUrl : null,
    model: enabled ? model : null,
    hasKey: !!apiKey,
    requiresKey: enabled && provider !== 'ollama' ? !apiKey : false,
    timeoutMs,
  };
}

function resolveKey(env = process.env) { return String(env.CVS_LLM_API_KEY || '').trim(); }

export function assertAllowedPath(pathStr) {
  const s = String(pathStr || '').trim();
  if (!s) throw new AgentError('E_AGENT_OP', 'op.path is required');
  if (/\.\.|__proto__|prototype|constructor/.test(s)) throw new AgentError('E_AGENT_OP', `op.path not allowed: ${s}`);
  const root = s.split(/[.[]/)[0];
  if (!ALLOWED_ROOTS.includes(root)) throw new AgentError('E_AGENT_OP', `op.path root "${root}" is not editable by the agent (allowed: ${ALLOWED_ROOTS.join(', ')})`);
  return s;
}

/** Validate + normalize an ops list from model output. Returns cloned ops or throws AgentError. */
export function sanitizeOps(rawOps) {
  if (rawOps === undefined || rawOps === null) return [];
  if (!Array.isArray(rawOps)) throw new AgentError('E_AGENT_PARSE', 'ops must be an array');
  if (rawOps.length > MAX_OPS) throw new AgentError('E_AGENT_OP', `too many ops (${rawOps.length} > ${MAX_OPS})`);
  return rawOps.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentError('E_AGENT_OP', `ops[${i}] must be an object`);
    const op = String(raw.op || 'set');
    if (!['set', 'merge', 'delete'].includes(op)) throw new AgentError('E_AGENT_OP', `ops[${i}].op "${op}" is not allowed (set|merge|delete)`);
    const path = assertAllowedPath(raw.path);
    if (op !== 'delete' && !Object.prototype.hasOwnProperty.call(raw, 'value')) {
      throw new AgentError('E_AGENT_OP', `ops[${i}] (${op} ${path}) needs a value`);
    }
    return { op, path, ...(op !== 'delete' ? { value: raw.value } : {}) };
  });
}

/**
 * Pure apply: never mutates input. Returns { spec, applied, issues }.
 * Bad paths are collected as issues (not thrown) so callers can report all at once.
 */
export function applySpecOps(spec, rawOps) {
  const ops = sanitizeOps(rawOps);
  const out = structuredClone(spec);
  const applied = [];
  const issues = [];
  ops.forEach((item, index) => {
    try {
      const before = hasAtPath(out, item.path) ? structuredClone(getAtPath(out, item.path)) : undefined;
      applyOverrideOp(out, { ...item, id: `agent-op-${index + 1}` });
      const after = item.op === 'delete' ? undefined : structuredClone(getAtPath(out, item.path));
      applied.push({ index, op: item.op, path: item.path, before, after });
    } catch (e) {
      issues.push({ code: e.code || 'E_AGENT_OP', path: item.path, index, message: String(e.message || e) });
    }
  });
  return { spec: out, applied, issues };
}

/** Build a compact spec context for the model (omits giant asset lists/patches). */
export function specContext(spec) {
  const s = spec || {};
  return {
    meta: s.meta,
    format: s.format,
    look: s.look,
    structure: s.structure,
    rounds: (s.rounds || []).map((r) => ({ id: r.id, name: r.name, card: r.card, style: r.style })),
    opening: s.opening,
    moreCard: s.moreCard,
    flash: s.flash,
    ending: s.ending,
    render: s.render,
    audio: s.audio ? { mood: s.audio.mood, bpm: s.audio.bpm, vo: Array.isArray(s.audio.vo) ? s.audio.vo.length : 0 } : null,
  };
}

export function buildMessages(spec, message) {
  const system = [
    'You are the CVS Studio agent. You edit a deterministic video spec by emitting ONLY typed JSON ops.',
    'Reply with ONE JSON object and nothing else:',
    '{"summary":"one short sentence in the user language","ops":[{"op":"set","path":"...","value":...}]}',
    'Rules:',
    '- Allowed roots: ' + ALLOWED_ROOTS.join(', ') + '.',
    '- Allowed ops: set (default), merge (object deep-merge), delete.',
    '- Paths use dot notation with selectors: rounds[id=r01].style.copy.title or rounds[0].card.keyword.',
    '- Only edit existing paths (or set keys under an existing object); never invent page paths or templates.',
    '- Keep on-screen copy short: titles <= 14 full-width chars, subtitles <= 24, CTA <= 8; match the language of the spec/user.',
    '- To change total duration, set ONLY format.duration (and meta.title if it states the duration); do NOT edit structure.* — the runtime auto-fits structure to match.',
    '- Prefer the smallest set of ops that satisfies the request (<= 12 ops). Never output markdown, code fences or comments.',
    '- If the request cannot be satisfied by spec ops, return {"summary":"...","ops":[]} and explain briefly in summary.',
  ].join('\n');
  const user = JSON.stringify({ request: String(message || ''), spec: specContext(spec) });
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** Extract the first balanced JSON object from model text. */
export function extractJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new AgentError('E_AGENT_PARSE', 'model did not return a JSON object');
  try { return JSON.parse(s.slice(start, end + 1)); }
  catch (e) { throw new AgentError('E_AGENT_PARSE', `model returned invalid JSON: ${e.message}`); }
}

/** Raw model call. Supports OpenAI-compatible, Ollama (/v1/chat/completions) and Anthropic Messages. */
export async function callLlm({ config, messages, env = process.env, fetchImpl = globalThis.fetch }) {
  if (!config.enabled) throw new AgentError('E_AGENT_DISABLED', 'LLM agent is not configured (set CVS_LLM_BASE_URL, CVS_LLM_MODEL, optionally CVS_LLM_API_KEY)', { status: 503 });
  const key = resolveKey(env);
  if (config.provider !== 'ollama' && !key) throw new AgentError('E_AGENT_DISABLED', 'CVS_LLM_API_KEY is required for this provider', { status: 503 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), config.timeoutMs);
  try {
    let url; let headers = { 'Content-Type': 'application/json' }; let body;
    if (config.provider === 'anthropic') {
      url = `${config.baseUrl}/v1/messages`;
      headers = { ...headers, 'x-api-key': key, 'anthropic-version': '2023-06-01' };
      body = {
        model: config.model, max_tokens: 2048,
        system: messages.find((m) => m.role === 'system')?.content || '',
        messages: messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content })),
      };
    } else {
      url = `${config.baseUrl}/chat/completions`;
      if (key) headers.Authorization = `Bearer ${key}`;
      body = { model: config.model, messages, temperature: 0.2, stream: false };
    }
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    } catch (e) {
      if (controller.signal.aborted) throw new AgentError('E_AGENT_TIMEOUT', `LLM request timed out after ${config.timeoutMs}ms`);
      throw new AgentError('E_AGENT_NETWORK', `LLM request failed: ${e.message || e}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let detail = '';
      try { const j = JSON.parse(text); detail = j?.error?.message || j?.message || ''; } catch { detail = text.slice(0, 200); }
      throw new AgentError('E_AGENT_UPSTREAM', `LLM provider returned ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    let data;
    try { data = JSON.parse(text); } catch { throw new AgentError('E_AGENT_PARSE', 'LLM provider returned non-JSON response'); }
    if (config.provider === 'anthropic') {
      const parts = Array.isArray(data.content) ? data.content : [];
      return parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
    }
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
    if (typeof data?.message?.content === 'string') return data.message.content; // some Ollama variants
    throw new AgentError('E_AGENT_PARSE', 'LLM response carried no message content');
  } finally { clearTimeout(timer); }
}

const round3 = (n) => Number(Number(n).toFixed(3));
const roundToStep = (v, step) => Math.round(v / step) * step;

/** Fit structure for a FIXED round count (doesn't clamp rounds like fitStructure's quality heuristic). */
export function fitForFixedRounds(D, n) {
  const flash = { count: D >= 10 ? 8 : 0, each: 0.25 };
  const moreCard = D >= 8 ? 1 : 0.5;
  const opening = D >= 10 ? Math.max(1, roundToStep(D * 0.2, 0.5)) : Math.min(1, roundToStep(D * 0.1, 0.25));
  const ending = D >= 10 ? Math.max(1, roundToStep(D * 0.15, 0.5)) : Math.min(1, roundToStep(D * 0.1, 0.25));
  const overhead = () => opening + ending + moreCard + flash.count * flash.each;
  let round = roundToStep((D - overhead()) / n, 0.25);
  if (!(round > 0)) round = Math.max(0.05, (D - overhead()) / n);
  let adjOpening = D - ending - moreCard - flash.count * flash.each - n * round;
  while (adjOpening < 0.05 && round > 0.05) {
    round = Math.max(0.05, Number((round - 0.05).toFixed(3)));
    adjOpening = D - ending - moreCard - flash.count * flash.each - n * round;
  }
  while (adjOpening < 0.05 && flash.count > 0) {
    flash.count -= 1;
    adjOpening = D - ending - moreCard - flash.count * flash.each - n * round;
  }
  const card = Math.max(0.01, Math.min(1, round / 3, round - 0.01));
  return { opening: round3(adjOpening), round: round3(round), card: round3(card), ending: round3(ending), moreCard: round3(moreCard), flash: { count: flash.count, each: flash.each } };
}

/** Deterministic structure re-fit when ops change format.duration (model shouldn't do duration math). */
export function durationFixupOps(candidate, ops) {
  const changesDuration = ops.some((o) => o.path === 'format.duration' && o.op !== 'delete');
  if (!changesDuration) return [];
  const D = Number(candidate?.format?.duration);
  if (!Number.isFinite(D) || D < 4) return [];
  const roundCount = Array.isArray(candidate.rounds) ? candidate.rounds.length : 0;
  if (!roundCount) return [];
  let fit = fitStructure(D, roundCount);
  if (fit.rounds !== roundCount) fit = { structure: fitForFixedRounds(D, roundCount), rounds: roundCount };
  const desired = [
    ['structure.opening', fit.structure.opening],
    ['structure.round', fit.structure.round],
    ['structure.card', fit.structure.card],
    ['structure.ending', fit.structure.ending],
    ['structure.moreCard', fit.structure.moreCard],
    ['structure.flash.count', fit.structure.flash.count],
    ['structure.flash.each', fit.structure.flash.each],
  ];
  const auto = [];
  for (const [path, value] of desired) {
    let current;
    try { current = getAtPath(candidate, path); } catch { current = undefined; }
    if (current !== value) auto.push({ op: 'set', path, value, auto: true });
  }
  return auto;
}

/**
 * Apply ops → validate; if duration changed and structure no longer matches, re-fit structure
 * deterministically and return the expanded ops so apply replays identically.
 */
function finalizeOps(spec, ops) {
  const filtered = [];
  for (const o of ops) {
    if (o.op !== 'delete') {
      let before;
      try { before = hasAtPath(spec, o.path) ? getAtPath(spec, o.path) : undefined; } catch { before = undefined; }
      if (JSON.stringify(before) === JSON.stringify(o.value)) continue;
    }
    filtered.push(o);
  }
  ops = filtered;
  const first = applySpecOps(spec, ops);
  if (first.issues.length) return { valid: false, issues: first.issues, candidateSpec: null, applied: first.applied, ops, autoFit: false };
  let candidate;
  try { candidate = normalizeSpec(first.spec); }
  catch (e) { return { valid: false, issues: [{ code: e.code || 'E_AGENT_VALIDATE', path: '$', message: String(e.message || e) }], candidateSpec: null, applied: first.applied, ops, autoFit: false }; }
  let errs = validateSpec(candidate).filter((i) => i.level === 'error');
  if (errs.some((e) => e.code === 'E_DURATION')) {
    const autoOps = durationFixupOps(candidate, ops);
    if (autoOps.length) {
      const second = applySpecOps(candidate, autoOps);
      if (!second.issues.length) {
        try {
          const refit = normalizeSpec(second.spec);
          const errs2 = validateSpec(refit).filter((i) => i.level === 'error');
          if (!errs2.length) {
            return {
              valid: true, issues: [], candidateSpec: refit, autoFit: true,
              ops: [...ops, ...autoOps],
              applied: [...first.applied, ...second.applied.map((d) => ({ ...d, auto: true }))],
            };
          }
          errs = errs2;
        } catch (e) {
          errs.push({ code: e.code || 'E_AGENT_VALIDATE', path: '$', message: String(e.message || e) });
        }
      }
    }
  }
  return {
    valid: errs.length === 0,
    issues: errs.map((i) => ({ code: i.code, path: i.path, message: i.message })),
    candidateSpec: errs.length === 0 ? candidate : null,
    applied: first.applied, ops, autoFit: false,
  };
}

/**
 * Full plan: prompt model → parse → sanitize → apply to clone → validate.
 * Returns { ok, summary, ops, applied, diff, valid, issues, candidateSpec }.
 */
export async function planAgentOps({ spec, message, config, env = process.env, fetchImpl = globalThis.fetch }) {
  const text = String(message || '').trim();
  if (!text) throw new AgentError('E_AGENT_INPUT', 'message is required');
  if (text.length > 4000) throw new AgentError('E_AGENT_INPUT', 'message is too long (max 4000 chars)');
  const normalized = normalizeSpec(spec);
  const messages = buildMessages(normalized, text);
  const raw = await callLlm({ config, messages, env, fetchImpl });
  const parsed = extractJson(raw);
  const ops = sanitizeOps(parsed.ops || []);
  const baseSummary = String(parsed.summary || '').slice(0, 300);
  const fin = finalizeOps(normalized, ops);
  const summary = fin.autoFit ? `${baseSummary}${baseSummary ? ' ' : ''}（已自动重排结构以精确匹配时长）`.slice(0, 300) : baseSummary;
  return {
    ok: fin.valid && fin.ops.length > 0,
    summary,
    ops: fin.ops,
    applied: fin.applied,
    diff: fin.applied,
    autoFit: fin.autoFit,
    valid: fin.valid,
    issues: fin.issues,
    candidateSpec: fin.candidateSpec,
  };
}

/** Validate a candidate produced elsewhere (e.g. apply endpoint) — same contract as plan. */
export function validateCandidate(spec, rawOps) {
  const normalized = normalizeSpec(spec);
  const ops = sanitizeOps(rawOps);
  const fin = finalizeOps(normalized, ops);
  return { valid: fin.valid, issues: fin.issues, diff: fin.applied, applied: fin.applied, ops: fin.ops, autoFit: fin.autoFit, candidateSpec: fin.candidateSpec };
}
