/** .cube LUT parsing, validation and licence metadata normalisation. */

const MAX_LUT_BYTES = 2 * 1024 * 1024;
const MAX_LUT_SIZE = 128;

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  throw e;
}

export function parseCubeLut(text) {
  const source = String(text || '');
  if (!source.trim()) fail('E_LUT_INVALID', 'LUT file is empty');
  if (Buffer.byteLength(source, 'utf8') > MAX_LUT_BYTES) fail('E_LUT_SIZE', 'LUT file exceeds 2 MiB');
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let size = null;
  let title = '';
  let min = [0, 0, 0];
  let max = [1, 1, 1];
  const data = [];
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('//')) continue;
    if (/^TITLE\b/i.test(line)) {
      title = line.replace(/^TITLE\b\s*/i, '').replace(/^['"]|['"]$/g, '').trim();
      continue;
    }
    if (/^LUT_3D_SIZE\b/i.test(line)) {
      size = Number(line.replace(/^LUT_3D_SIZE\b\s*/i, ''));
      continue;
    }
    if (/^LUT_1D_SIZE\b/i.test(line)) fail('E_LUT_INVALID', 'only LUT_3D_SIZE .cube files are supported');
    if (/^DOMAIN_MIN\b/i.test(line)) {
      min = line.replace(/^DOMAIN_MIN\b\s*/i, '').split(/\s+/).map(Number);
      continue;
    }
    if (/^DOMAIN_MAX\b/i.test(line)) {
      max = line.replace(/^DOMAIN_MAX\b\s*/i, '').split(/\s+/).map(Number);
      continue;
    }
    if (/^[A-Za-z_]+/.test(line)) continue;
    const values = line.split(/\s+/).map(Number);
    if (values.length < 3 || values.slice(0, 3).some((v) => !Number.isFinite(v))) {
      fail('E_LUT_DATA', `invalid LUT data row: ${line.slice(0, 80)}`);
    }
    data.push(values.slice(0, 3));
  }
  if (!Number.isInteger(size) || size < 2 || size > MAX_LUT_SIZE) {
    fail('E_LUT_SIZE', `LUT_3D_SIZE must be an integer 2..${MAX_LUT_SIZE}`);
  }
  if (min.length !== 3 || max.length !== 3 || min.some((v) => !Number.isFinite(v)) || max.some((v) => !Number.isFinite(v))) {
    fail('E_LUT_DATA', 'LUT domain must contain three finite numbers');
  }
  if (min.some((v, i) => v >= max[i])) fail('E_LUT_DATA', 'LUT domain min must be lower than max');
  const expected = size ** 3;
  if (data.length !== expected) fail('E_LUT_DATA', `LUT data count ${data.length} != ${size}^3 (${expected})`);
  if (data.some((rgb) => rgb.some((v) => v < 0 || v > 1))) fail('E_LUT_DATA', 'LUT data values must be in [0,1]');
  return { size, title, min, max, data };
}

export function validateCubeLut(text) {
  try {
    const lut = parseCubeLut(text);
    return { ok: true, issues: [], summary: { size: lut.size, title: lut.title, entries: lut.data.length } };
  } catch (error) {
    return { ok: false, issues: [{ code: error.code || 'E_LUT_INVALID', message: error.message }], summary: null };
  }
}

export function normalizeLutMetadata(input = {}) {
  const clean = (v, max = 160) => String(v || '').trim().slice(0, max);
  const sourceUrl = clean(input.sourceUrl || input.source_url, 500);
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) fail('E_LUT_METADATA', 'sourceUrl must be an http(s) URL');
  const licenseUrl = clean(input.licenseUrl || input.license_url, 500);
  if (licenseUrl && !/^https?:\/\//i.test(licenseUrl)) fail('E_LUT_METADATA', 'licenseUrl must be an http(s) URL');
  return {
    name: clean(input.name || input.title, 120),
    author: clean(input.author, 120),
    sourceUrl,
    license: clean(input.license || 'unknown', 80),
    licenseUrl,
    allowRedistribution: input.allowRedistribution === true,
  };
}
