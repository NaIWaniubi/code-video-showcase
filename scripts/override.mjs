#!/usr/bin/env node
/**
 * override.mjs — cvs override list|set|remove|clear|validate|apply
 *
 * 人工覆盖层（与 spec 分离的 overrides.json）的编辑入口。
 * 只增删改覆盖文件本身，不改写 spec；build/plan 自动读取同级 overrides.json。
 *
 *   cvs override list [--spec project.spec.json] [--json]
 *   cvs override set "rounds[id=r01].style.copy.title" "新标题" [--spec f]
 *   cvs override set "render.transitionDuration" 0.5 --raw   # 强制当字符串
 *   cvs override remove "rounds[id=r01].style.copy.title" [--spec f]
 *   cvs override clear [--spec f]
 *   cvs override validate [--spec f] [--json]
 *   cvs override apply [--spec f] [--out applied.spec.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  OVERRIDES_FILE, defaultOverridesPath, readOverridesFile, writeOverridesFile,
  emptyOverridesDoc, applyOverrides, normalizeOverrides, overridesDigest,
} from '../lib/overrides.mjs';

const exit = (code) => { process.exitCode = code; };
const usage = `Usage: cvs override <list|set|remove|clear|validate|apply> [options]
  --spec <file>    target spec (default ./project.spec.json)
  --file <file>    explicit overrides file (default <spec dir>/${OVERRIDES_FILE})
  --op <op>        set|merge|delete (default set)
  --raw            keep value as string (do not JSON.parse)
  --out <file>     (apply) write the merged spec copy
  --json           machine-readable output
  --by <who>       attribution stored on item (default user)
  --reason <text>  optional reason stored on item`;

function parse(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const k = a.slice(2);
    if (k === 'help') { flags.help = true; continue; }
    if (['raw', 'json'].includes(k)) { flags[k] = true; continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[k] = true;
    else { flags[k] = next; i++; }
  }
  return { flags, words };
}

function resolveSpec(flags) {
  const spec = path.resolve(String(flags.spec || 'project.spec.json'));
  if (!fs.existsSync(spec)) {
    const e = new Error(`spec not found: ${spec}`);
    e.code = 'E_SPEC_MISSING';
    throw e;
  }
  return spec;
}

function overridesFileFor(spec, flags) {
  return flags.file ? path.resolve(String(flags.file)) : defaultOverridesPath(spec);
}

function loadDoc(file) {
  if (!fs.existsSync(file)) return emptyOverridesDoc();
  return readOverridesFile(file);
}

function parseValue(raw, flags) {
  if (flags.raw) return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

function main() {
  const { flags, words } = parse(process.argv.slice(2));
  const sub = words[0];
  if (flags.help || !sub) {
    console.log(usage);
    exit(flags.help ? 0 : 2);
    return;
  }

  if (sub === 'list') {
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    const doc = loadDoc(file);
    if (flags.json) {
      console.log(JSON.stringify({ file, digest: overridesDigest(doc), count: doc.items.length, items: doc.items }, null, 2));
      return;
    }
    console.log(`[overrides] ${file}${fs.existsSync(file) ? '' : ' (absent)'} · ${doc.items.length} item(s) · digest ${overridesDigest(doc)}`);
    doc.items.forEach((it, i) => {
      const val = Object.prototype.hasOwnProperty.call(it, 'value') ? JSON.stringify(it.value) : '';
      console.log(`  ${i + 1}. ${it.id ? `[${it.id}] ` : ''}${it.op} ${it.path}${val ? ` = ${val}` : ''}${it.by ? `  (by ${it.by})` : ''}`);
    });
    return;
  }

  if (sub === 'set') {
    const p = words[1];
    const hasValue = words.length >= 3;
    const op = flags.op !== undefined ? String(flags.op) : 'set';
    if (!p || (op !== 'delete' && !hasValue)) {
      console.error('usage: cvs override set <path> <value> [--op set|merge|delete] [--raw]');
      exit(2);
      return;
    }
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    const doc = loadDoc(file);
    const item = {
      id: `ov-${doc.items.length + 1}`,
      op,
      path: p,
      ...(op !== 'delete' ? { value: parseValue(words.slice(2).join(' '), flags) } : {}),
      by: flags.by ? String(flags.by) : 'user',
      ...(flags.reason ? { reason: String(flags.reason) } : {}),
    };
    // 校验：先确认 path 在 spec 上可解析（错路径当场拒绝，不写半成品文件）
    const specRaw = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const probe = applyOverrides(specRaw, { version: 1, items: [item] });
    if (!probe.applied.length) {
      console.error(`[error] [E_OVERRIDE_PATH] ${probe.warnings[0]?.message || `bad override path ${p}`}`);
      exit(10);
      return;
    }
    // 同一 path 的旧 set/merge 被替换（避免同键堆叠）；delete 覆盖所有同 path 项
    const items = doc.items.filter((it) => it.path !== p);
    items.push(item);
    const saved = writeOverridesFile(file, { version: 1, items });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, file, item, digest: overridesDigest(saved) }));
    } else {
      console.log(`[override] ${op} ${p} → ${file} (${saved.items.length} item(s), digest ${overridesDigest(saved)})`);
    }
    return;
  }

  if (sub === 'remove') {
    const p = words[1];
    const id = flags.id;
    if (!p && !id) { console.error('usage: cvs override remove <path> | --id <id>'); exit(2); return; }
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    const doc = loadDoc(file);
    const before = doc.items.length;
    const items = doc.items.filter((it) => (id ? it.id !== String(id) : it.path !== p));
    writeOverridesFile(file, { version: 1, items });
    const removed = before - items.length;
    if (flags.json) console.log(JSON.stringify({ ok: true, removed, remaining: items.length }));
    else console.log(`[override] removed ${removed} item(s); ${items.length} remaining`);
    exit(removed ? 0 : 0);
    return;
  }

  if (sub === 'clear') {
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    writeOverridesFile(file, emptyOverridesDoc());
    if (flags.json) console.log(JSON.stringify({ ok: true, cleared: file }));
    else console.log(`[override] cleared ${file}`);
    return;
  }

  if (sub === 'validate') {
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    const specRaw = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    let doc;
    try { doc = loadDoc(file); }
    catch (e) { console.error(`[error] [${e.code || 'E_OVERRIDES_INVALID'}] ${e.message}`); exit(10); return; }
    const res = applyOverrides(specRaw, doc);
    const out = { ok: res.warnings.length === 0, file, count: res.count, applied: res.applied.length, digest: res.digest, warnings: res.warnings };
    if (flags.json) console.log(JSON.stringify(out, null, 2));
    else {
      for (const w of res.warnings) console.error(`[warn] [${w.code}] ${w.path}: ${w.message}`);
      console.log(`${out.ok ? '✓' : '✗'} overrides valid: ${res.applied.length}/${res.count} applied · digest ${res.digest}`);
    }
    exit(out.ok ? 0 : 10);
    return;
  }

  if (sub === 'apply') {
    const specPath = resolveSpec(flags);
    const file = overridesFileFor(specPath, flags);
    const specRaw = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    const doc = loadDoc(file);
    const res = applyOverrides(specRaw, doc);
    for (const w of res.warnings) console.error(`[warn] [${w.code}] ${w.path}: ${w.message}`);
    const text = JSON.stringify(res.spec, null, 2) + '\n';
    if (flags.out && flags.out !== true) {
      const outPath = path.resolve(String(flags.out));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, text);
      console.log(`[override] applied ${res.applied.length}/${res.count} → ${outPath}`);
    } else {
      process.stdout.write(text);
    }
    return;
  }

  console.error(`[error] [E_UNKNOWN_SUBCOMMAND] cvs override ${sub}\n${usage}`);
  exit(2);
}

try { main(); } catch (e) {
  console.error(`[error] [${e.code || 'E_OVERRIDE'}] ${e.message || e}`);
  exit(10);
}
