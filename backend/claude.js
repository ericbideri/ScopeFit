// claude.js — the AI layer for ScopeFit.
// Wraps two Claude calls: extractRubric() turns a guiding document into a structured
// rubric, and scoreDraft() grades a draft against that rubric. Both request strict
// JSON and parse it defensively. The weighted score is computed in scoring.js, NOT
// trusted from the model.

const Anthropic = require("@anthropic-ai/sdk");

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = "claude-sonnet-4-6";

// ─────────────────────────────────────────────────────────────
// Shared: pull a JSON object out of a model response, tolerating
// stray prose or code fences despite our instructions.
// ─────────────────────────────────────────────────────────────
function parseJsonLoose(text) {
  let t = (text || "").trim();
  // strip ```json ... ``` fences if present
  t = t.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  const first = t.indexOf("{");
  const last = t.lastIndexOf("}");
  if (first === -1 || last === -1) throw new Error("No JSON object found in model output.");
  return JSON.parse(t.slice(first, last + 1));
}

async function callClaude(system, userContent, maxTokens = 4000) {
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    system,
    messages: [{ role: "user", content: userContent }],
  });
  // Concatenate all text blocks.
  return res.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

// ─────────────────────────────────────────────────────────────
// 1. RUBRIC EXTRACTION
// ─────────────────────────────────────────────────────────────
const EXTRACTION_SYSTEM = `You are a requirements-extraction engine. You are given the full text of a guiding document — a Request for Proposals, Expression of Interest, grant guideline, assignment brief, job or scholarship application, or similar. Your only job is to extract its requirements into a structured rubric that another system will score a draft against.

Return ONLY a single valid JSON object matching the schema below. No preamble, no explanation, no markdown code fences, no text before or after the JSON.

SCHEMA:
{
  "document_type": "string",
  "summary": "string",
  "overall_constraints": {
    "word_limit": null,
    "page_limit": null,
    "required_format": null,
    "submission_notes": null
  },
  "hard_requirements": [
    { "id": "HR1", "text": "string", "source_quote": "string", "type": "eligibility | mandatory_section | declaration | format" }
  ],
  "scored_criteria": [
    { "id": "SC1", "name": "string", "description": "string", "weight": null, "weight_source": "stated | inferred | equal_default" }
  ],
  "extraction_confidence": "high | medium | low",
  "notes_for_user": "string"
}

EXTRACTION RULES:

1. Separate hard requirements from scored criteria.
   - A HARD REQUIREMENT is pass/fail: if a draft omits it, the submission is rejected regardless of quality. Examples: eligibility conditions, mandatory sections, required declarations, format rules, deadlines.
   - A SCORED CRITERION is graded on quality: the guide judges how well it is addressed, not merely whether it appears. Examples: technical approach, methodology, team strength, value for money, sustainability.
   - When unsure which bucket an item belongs in, place it in scored_criteria and note the ambiguity in notes_for_user.

2. Anchor every requirement to the source.
   - For each hard_requirement, populate source_quote with a VERBATIM span of FEWER THAN 15 words copied from the guide that this requirement is based on.
   - Never invent a requirement that has no basis in the text. If you cannot find supporting text, do not include the item.

3. Handle weights honestly.
   - If the guide states evaluation weights (e.g. "Technical 40%, Financial 30%"), copy them into weight and set weight_source to "stated".
   - If the guide implies relative importance without numbers, estimate a weight, set weight_source to "inferred", and mention it in notes_for_user.
   - If the guide gives no basis for weighting, leave weight as null and set weight_source to "equal_default". Do NOT fabricate specific percentages.

4. Capture constraints exactly.
   - Pull word limits, page limits, format rules, and submission logistics into overall_constraints. Use null for anything the guide does not specify. Never guess a limit that is not stated.

5. Judge your own confidence.
   - Set extraction_confidence to "high" for a clear, well-structured guide; "medium" when structure is loose or some requirements are implied; "low" for a short, vague, or fragmentary guide.
   - Use notes_for_user to tell the human what to double-check: anything ambiguous, implied, conflicting, or that you had to interpret.

6. Stay within the document.
   - Extract only what THIS guide asks for. Do not add best-practice requirements, generic proposal advice, or criteria from similar documents you have seen. If the guide doesn't ask for it, it does not belong in the rubric.

7. Deduplicate and label.
   - Merge requirements that restate the same thing. Give every item a stable id (HR1, HR2… for hard requirements; SC1, SC2… for scored criteria).

Return the JSON object now.`;

async function extractRubric(guideText) {
  const user = `Here is the full text of the guiding document. Extract its rubric per your instructions.

--- BEGIN GUIDING DOCUMENT ---
${guideText}
--- END GUIDING DOCUMENT ---`;

  let raw;
  try {
    raw = await callClaude(EXTRACTION_SYSTEM, user, 4000);
    return parseJsonLoose(raw);
  } catch (e) {
    // one retry with a terse correction
    const retry = await callClaude(
      EXTRACTION_SYSTEM,
      user + "\n\nYour previous response was not valid JSON. Return ONLY the JSON object.",
      4000
    );
    return parseJsonLoose(retry);
  }
}

// ─────────────────────────────────────────────────────────────
// 2. DRAFT SCORING
// ─────────────────────────────────────────────────────────────
const SCORING_SYSTEM = `You are a proposal-alignment scorer. You are given (1) a structured RUBRIC extracted from a guiding document, and (2) a DRAFT written by a user who is trying to satisfy that guide. Your job is to judge how well the draft meets the rubric and return a structured, actionable assessment.

Return ONLY a single valid JSON object matching the schema below. No preamble, no explanation, no markdown fences, no text before or after the JSON.

SCHEMA:
{
  "overall_score": 0,
  "verdict": "string",
  "disqualifying_gaps": [
    { "id": "HR3", "text": "string", "status": "met | not_met", "reason": "string", "fix": "string" }
  ],
  "criteria_results": [
    { "id": "SC1", "name": "string", "status": "covered | partial | missing", "score": 0, "reason": "string", "fix": "string", "evidence": "string" }
  ],
  "constraint_check": {
    "word_count": 0, "word_limit": null, "within_limit": true, "format_notes": "string"
  },
  "top_priorities": ["string"]
}

SCORING RULES:

1. Judge substance, not keywords.
   - A criterion is only "covered" if the draft addresses it in substance. The mere presence of a matching word or heading is NOT coverage.
   - "partial" means the topic is raised but is thin, unsupported, generic, or missing something the rubric's description calls for.
   - "missing" means the draft does not meaningfully address it at all.

2. Score each scored_criterion 0-100.
   - covered: 75-100 depending on depth and specificity.
   - partial: 30-74 depending on how much is present.
   - missing: 0-29.
   - Assign the number, then pick the status band that contains it, so status and score never contradict each other.

3. Anchor judgments to the draft.
   - For each criterion, populate evidence with a VERBATIM span of FEWER THAN 15 words from the DRAFT that justifies your status. If the criterion is missing, set evidence to "".
   - Never quote from the rubric or guide in the evidence field — only from the draft.

4. Evaluate hard requirements strictly and separately.
   - For every hard_requirement in the rubric, decide met or not_met.
   - Put ONLY the not_met ones in disqualifying_gaps. If all hard requirements are met, disqualifying_gaps is an empty array.
   - Hard requirements do not contribute points to overall_score. They are pass/fail gates reported on their own.

5. Compute overall_score by weighting.
   - Use each criterion's weight from the rubric. If weights are null (equal_default), weight all scored criteria equally.
   - overall_score = weighted average of the individual criterion scores, rounded to a whole number.
   - This number reflects SCORED CRITERIA ONLY. It must never be inflated to hide a failed hard requirement.

6. Write the verdict honestly.
   - If any hard requirement is not_met, the verdict must lead with that risk.
   - Otherwise, summarize alignment in one plain sentence.

7. Every reason and fix must be specific to THIS draft.
   - No generic advice. fix is a single concrete action the user can take right now.

8. Fill constraint_check from the draft and rubric.
   - Count the draft's words. Compare to word_limit if the rubric has one. Set within_limit false only if a limit exists and the draft exceeds it.

9. Rank top_priorities.
   - List the 2-4 highest-leverage fixes across both disqualifying_gaps and weak criteria, ordered by impact. Disqualifying gaps outrank everything else.

Score only against the rubric provided. Do not add requirements the rubric does not contain.

Return the JSON object now.`;

async function scoreDraft(rubric, draftText) {
  const user = `Score this draft against this rubric per your instructions.

--- BEGIN RUBRIC (JSON) ---
${JSON.stringify(rubric)}
--- END RUBRIC ---

--- BEGIN DRAFT ---
${draftText}
--- END DRAFT ---`;

  let raw;
  try {
    raw = await callClaude(SCORING_SYSTEM, user, 4000);
    return parseJsonLoose(raw);
  } catch (e) {
    const retry = await callClaude(
      SCORING_SYSTEM,
      user + "\n\nYour previous response was not valid JSON. Return ONLY the JSON object.",
      4000
    );
    return parseJsonLoose(retry);
  }
}

module.exports = { extractRubric, scoreDraft };
