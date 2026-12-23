// Feature vocabulary excludes addresses, constants, register identities and versions.
export const dimensions = 2048;
export function featureHash(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619) >>> 0;
  }
  return hash % dimensions;
}
export function featureCounts(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 32768 ||
      tokens.some(token => typeof token !== 'string' || token.length > 128 || !/^[a-z][a-z0-9]*\|(?:(?:r[0-9]{1,4}|m[0-9]{1,4}_(?:stack|rip|other)|imm|other)(?:,(?:r[0-9]{1,4}|m[0-9]{1,4}_(?:stack|rip|other)|imm|other))*)?$/.test(token))) {
    throw new TypeError('Expected bounded normalized instruction tokens');
  }
  const counts = new Map();
  for (let size = 1; size <= 3; size++) {
    for (let index = 0; index + size <= tokens.length; index++) {
      const bucket = featureHash(tokens.slice(index, index + size).join(' '));
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
    }
  }
  return counts;
}
