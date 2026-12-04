import { inspectVirtualProfile, inspectMiraboxProfile } from './frame-profile-schema.mts';

// Version 2 profile IDs retain their existing device pairings.
const presets = new Map([
  ['mirabox-n4', { id: 'mirabox-n4-beta', model: 'n4' }],
  ['mirabox-n4-cn', { id: 'mirabox-n4-cn', model: 'n4-cn' }],
]);

export function inspectReplacementIds(ids, id) {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.length > 64 ||
      !ids.every(item => typeof item === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(item) && item !== id))
    throw new TypeError('Invalid adapter replacement list');
  return ids;
}

export function inspectProfile(value) {
  if (Object.hasOwn(value ?? {}, 'replacesAdapters')) {
    const { replacesAdapters, ...definition } = value;
    const profile = inspectProfile(definition);
    return { ...profile, replacesAdapters: inspectReplacementIds(replacesAdapters, profile.id) };
  }
  if (value?.schemaVersion === 3 && value.driver === 'mirabox-n4-compatible') return inspectMiraboxProfile(value);
  if (value?.schemaVersion === 3) return inspectVirtualProfile(value);
  const preset = presets.get(value?.driver);
  if (!preset || value.kind !== 'hellgato-device-profile' || value.schemaVersion !== 2 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 ||
      typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version) ||
      Object.keys(value).some(key => !['schemaVersion', 'kind', 'name', 'version', 'driver'].includes(key))) {
    throw new TypeError('Invalid device profile or unsupported driver preset');
  }
  return { ...preset, name: value.name, version: value.version, driver: value.driver };
}
