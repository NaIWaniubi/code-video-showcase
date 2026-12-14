/** Pure spec merge used when a generated workflow replaces editorial content. */
export function upsertSpecAsset(assets, asset) {
  const list = Array.isArray(assets) ? assets : [];
  const index = list.findIndex((row) => row.id === asset.id);
  if (index < 0) return [...list, asset];
  return list.map((row, i) => i === index ? { ...row, ...asset } : row);
}

export function mergeWorkflowSpec(previous, generated) {
  const before = previous && typeof previous === 'object' ? previous : {};
  const next = generated && typeof generated === 'object' ? generated : {};
  const preservedAudio = {};
  for (const key of ['bgm', 'vo', 'beats', 'master', 'duck']) {
    if (before.audio?.[key] !== undefined) preservedAudio[key] = before.audio[key];
  }
  return {
    ...next,
    assets: Array.isArray(before.assets) && before.assets.length ? before.assets : (next.assets || []),
    audio: { ...(next.audio || {}), ...preservedAudio },
    meta: { ...(next.meta || {}), ...(before.meta?.brandKit ? { brandKit: before.meta.brandKit } : {}) },
  };
}
