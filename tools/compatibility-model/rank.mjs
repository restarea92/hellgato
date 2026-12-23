import { dimensions, featureCounts } from './features.mjs';

export function rankRoles(model, tokens) {
  if (model?.schema !== 1 || model.features !== 'instruction-shapes-fnv1a-2048-v1' ||
      !Array.isArray(model.roles) || model.roles.length !== 5 || !Array.isArray(model.weights) ||
      model.weights.length !== model.roles.length || model.weights.some(row =>
        !Array.isArray(row) || row.length !== dimensions || row.some(value => !Number.isFinite(value)))) {
    throw new TypeError('Invalid role model');
  }
  const counts = featureCounts(tokens);
  const length = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return model.roles.map((role, index) => ({
    role, score: [...counts].reduce((sum, [bucket, count]) => sum + count / length * model.weights[index][bucket], 0),
    verified: false,
  })).sort((left, right) => right.score - left.score);
}

export function rankCandidates(model, role, candidates, limit = 8) {
  if (!model.roles.includes(role) || !Array.isArray(candidates) || candidates.length > 4096 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new TypeError('Invalid ranking request');
  const seen = new Set();
  return candidates.map(candidate => {
    if (!Number.isSafeInteger(candidate.rva) || candidate.rva <= 0 || candidate.rva > 0xffffffff || seen.has(candidate.rva)) {
      throw new TypeError('Invalid candidate address');
    }
    seen.add(candidate.rva);
    const scores = rankRoles(model, candidate.tokens);
    const own = scores.find(item => item.role === role).score;
    const other = Math.max(...scores.filter(item => item.role !== role).map(item => item.score));
    return { rva: candidate.rva, role, score: own - other, verified: false };
  }).sort((left, right) => right.score - left.score || left.rva - right.rva).slice(0, limit);
}
