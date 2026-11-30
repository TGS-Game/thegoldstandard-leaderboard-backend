// The game's sort order, shared by GET /get (service.js) and the top-10
// congratulations (congrats.js): score (higher first, or lower first on an
// ascending board), then the earlier update, then the entry id.
function compareEntries(left, right, isAscending) {
  const scoreDelta = isAscending ? left.score - right.score : right.score - left.score;
  if (scoreDelta !== 0) {
    return scoreDelta;
  }

  const dateDelta = left.updatedAt - right.updatedAt;
  if (dateDelta !== 0) {
    return dateDelta;
  }

  return left.id.localeCompare(right.id);
}

module.exports = { compareEntries };
