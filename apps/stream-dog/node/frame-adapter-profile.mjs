// Profile packages select an application-owned driver preset. No package value
// is interpreted as a path, command, executable argument, or host patch.
const presets = new Map([
  ['mirabox-n4', { id: 'mirabox-n4-beta', model: 'n4' }],
  ['mirabox-n4-cn', { id: 'mirabox-n4-cn', model: 'n4-cn' }],
]);

export function inspectProfile(value) {
  const preset = presets.get(value?.driver);
  if (!preset || value.kind !== 'hellgato-device-profile' || value.schemaVersion !== 2 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120 ||
      typeof value.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(value.version) ||
      Object.keys(value).some(key => !['schemaVersion', 'kind', 'name', 'version', 'driver'].includes(key))) {
    throw new TypeError('Invalid device profile or unsupported driver preset');
  }
  return { ...preset, name: value.name, version: value.version, driver: value.driver };
}
