import { inspectVirtualProfile, inspectMiraboxProfile } from './frame-profile-schema.mts';

export function inspectReplacementIds(ids, id) {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.length > 64 ||
      !ids.every(item => typeof item === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(item) && item !== id))
    throw new TypeError('Invalid adapter replacement list');
  return ids;
}

export function inspectHostControls(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => key !== 'knobBrightness') ||
      typeof value.knobBrightness !== 'boolean') throw new TypeError('Invalid host controls');
  return { knobBrightness: value.knobBrightness };
}

export function inspectProfile(value) {
  if (Object.hasOwn(value ?? {}, 'hostControls')) {
    const { hostControls, ...definition } = value;
    return { ...inspectProfile(definition), hostControls: inspectHostControls(hostControls) };
  }
  if (Object.hasOwn(value ?? {}, 'replacesAdapters')) {
    const { replacesAdapters, ...definition } = value;
    const profile = inspectProfile(definition);
    return { ...profile, replacesAdapters: inspectReplacementIds(replacesAdapters, profile.id) };
  }
  if (value?.schemaVersion === 3 && value.driver === 'mirabox-n4-compatible') return inspectMiraboxProfile({ ...value, driver: 'mirabox' });
  if (value?.schemaVersion === 3 && value.driver === 'mirabox') return inspectMiraboxProfile(value);
  if (value?.schemaVersion === 3) return inspectVirtualProfile(value);
  if (value?.driver !== 'mirabox-n4-cn' || value.kind !== 'hellgato-device-profile' || value.schemaVersion !== 2 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 ||
      typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version) ||
      Object.keys(value).some(key => !['schemaVersion', 'kind', 'name', 'version', 'driver'].includes(key))) {
    throw new TypeError('Invalid device profile or unsupported driver preset');
  }
  return { id: 'mirabox-n4-cn', model: 'n4-cn', name: value.name, version: value.version, driver: value.driver };
}
