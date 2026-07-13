// scoring.js — trust-but-verify layer.
// The model returns per-criterion scores and statuses, but we do NOT trust its
// arithmetic or its status/score consistency. This module recomputes the weighted
// overall score in code and reconciles any status that contradicts its number.
// It also counts words deterministically rather than relying on the model.

// Map a numeric score to its status band.
function bandFor(score) {
  if (score >= 75) return "covered";
  if (score >= 30) return "partial";
  return "missing";
}

function countWords(text) {
  return (text || "").trim().split(/\s+/).filter(Boolean).length;
}

// Reconcile and recompute a scoring result against the rubric.
// - fixes status/score contradictions (trusts the number)
// - recomputes overall_score as a weighted average in code
// - recomputes word count and within_limit deterministically
function reconcile(scoreResult, rubric, draftText) {
  const result = { ...scoreResult };
  const criteria = Array.isArray(result.criteria_results) ? result.criteria_results : [];

  // 1. Reconcile each criterion's status to match its number.
  for (const c of criteria) {
    let s = Number(c.score);
    if (!Number.isFinite(s)) s = 0;
    s = Math.max(0, Math.min(100, Math.round(s)));
    c.score = s;
    c.status = bandFor(s);
  }

  // 2. Recompute overall_score as a weighted average, in code.
  const rubricCriteria = (rubric && rubric.scored_criteria) || [];
  const weightById = {};
  let anyStatedWeight = false;
  for (const rc of rubricCriteria) {
    if (rc.weight != null && Number.isFinite(Number(rc.weight))) {
      weightById[rc.id] = Number(rc.weight);
      anyStatedWeight = true;
    }
  }

  let overall = 0;
  if (criteria.length > 0) {
    if (anyStatedWeight) {
      let wsum = 0, acc = 0;
      for (const c of criteria) {
        const w = weightById[c.id] != null ? weightById[c.id] : 0;
        acc += c.score * w;
        wsum += w;
      }
      // Any criterion with no stated weight contributes nothing to a weighted total;
      // if that leaves wsum at 0 (all weights missing), fall back to equal weighting.
      overall = wsum > 0 ? acc / wsum : criteria.reduce((a, c) => a + c.score, 0) / criteria.length;
    } else {
      overall = criteria.reduce((a, c) => a + c.score, 0) / criteria.length;
    }
  }
  result.overall_score = Math.round(overall);

  // 3. Deterministic constraint check.
  const wordLimit =
    rubric && rubric.overall_constraints ? rubric.overall_constraints.word_limit : null;
  const wc = countWords(draftText);
  result.constraint_check = {
    word_count: wc,
    word_limit: wordLimit != null ? Number(wordLimit) : null,
    within_limit: wordLimit != null ? wc <= Number(wordLimit) : true,
    format_notes:
      (result.constraint_check && result.constraint_check.format_notes) || "",
  };

  // 4. Guarantee disqualifying_gaps is an array.
  if (!Array.isArray(result.disqualifying_gaps)) result.disqualifying_gaps = [];

  return result;
}

module.exports = { reconcile, countWords, bandFor };
