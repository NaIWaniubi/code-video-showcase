/** Environment-backed secret references; values never enter persisted task data. */
export const SECRET_ENV_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSecretReference(value) {
  return isPlainObject(value)
    && Object.keys(value).length === 1
    && typeof value.env === 'string'
    && SECRET_ENV_RE.test(value.env);
}

export function validateSecretReference(value, errors, pathName = 'text') {
  if (typeof value === 'string') return value;
  if (!isPlainObject(value)) {
    errors.push({ path: pathName, message: 'must be a string or an environment reference object' });
    return null;
  }
  for (const key of Object.keys(value)) {
    if (key !== 'env') errors.push({ path: `${pathName}.${key}`, message: 'is not allowed' });
  }
  if (typeof value.env !== 'string' || !SECRET_ENV_RE.test(value.env)) {
    errors.push({ path: `${pathName}.env`, message: 'must match /^[A-Z_][A-Z0-9_]{0,127}$/' });
    return null;
  }
  return { env: value.env };
}

export function resolveBrowserActionSecrets(actions, { required = false, env = process.env } = {}) {
  const resolved = Array.isArray(actions) ? actions.map((action) => ({
    ...action,
    params: action && typeof action.params === 'object' && action.params !== null ? { ...action.params } : action?.params,
  })) : [];
  const errors = [];
  resolved.forEach((action, index) => {
    if (action?.action !== 'type' || !isSecretReference(action.params?.text)) return;
    const name = action.params.text.env;
    if (Object.hasOwn(env, name) && typeof env[name] === 'string') {
      action.params.text = env[name];
    } else if (required) {
      errors.push({
        path: `steps[${index}].params.text.env`,
        message: `environment variable ${name} is not set`,
      });
    }
  });
  return { ok: errors.length === 0, actions: resolved, errors };
}
