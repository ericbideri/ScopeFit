// popup.js — ScopeFit popup logic (vanilla JS).
// Screens: auth -> guide -> rubric confirm -> draft -> results. State kept in memory
// plus chrome.storage for the auth token and the cached rubric between opens.

const API = CONFIG.API_BASE;

// ── in-memory state ──
let state = {
  token: null,
  plan: "free",
  rubric: null,
  rubricId: null,
  lastScore: null, // for the delta
};

// ── tiny helpers ──
const $ = (id) => document.getElementById(id);
const show = (id) => $(id).classList.remove("hidden");
const hide = (id) => $(id).classList.add("hidden");
const screens = ["auth-screen","guide-screen","rubric-screen","draft-screen","results-screen","upgrade-screen"];
function goto(screenId) {
  screens.forEach((s) => hide(s));
  show(screenId);
}
function setLoading(on, text = "Working…") {
  $("loading-text").textContent = text;
  on ? show("loading") : hide("loading");
}
function showError(id, msg) {
  const el = $(id);
  el.textContent = msg;
  el.classList.remove("hidden");
}
function clearError(id) { $(id).classList.add("hidden"); }

async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers.Authorization = "Bearer " + state.token;
  const res = await fetch(API + path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Request failed");
    err.status = res.status;
    err.usage = data.usage;
    throw err;
  }
  return data;
}

// ── auth ──
async function doAuth(kind) {
  clearError("auth-error");
  const email = $("auth-email").value.trim();
  const password = $("auth-password").value;
  if (!email || !password) return showError("auth-error", "Enter your email and password.");
  setLoading(true, kind === "signup" ? "Creating your account…" : "Signing you in…");
  try {
    const data = await api("/auth/" + kind, { method: "POST", body: JSON.stringify({ email, password }) });
    state.token = data.token;
    state.plan = data.plan;
    await chrome.storage.local.set({ token: data.token });
    updatePlanBadge();
    show("signout-btn");
    goto("guide-screen");
  } catch (e) {
    showError("auth-error", e.message);
  } finally {
    setLoading(false);
  }
}

function updatePlanBadge() {
  const badge = $("plan-badge");
  badge.textContent = state.plan === "pro" ? "Pro" : "Free";
  badge.classList.toggle("pro", state.plan === "pro");
  badge.classList.remove("hidden");
}

async function signOut() {
  state = { token: null, plan: "free", rubric: null, rubricId: null, lastScore: null };
  await chrome.storage.local.remove(["token", "rubric", "rubricId"]);
  hide("plan-badge"); hide("signout-btn");
  goto("auth-screen");
}

// ── tabs on the guide screen ──
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    ["url","text","file"].forEach((n) => $("tab-" + n).classList.add("hidden"));
    $("tab-" + tab.dataset.tab).classList.remove("hidden");
  });
});

// ── grab selection from the page ──
async function grabSelection(targetId) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    chrome.tabs.sendMessage(tab.id, { type: "GET_SELECTION" }, (resp) => {
      if (resp && resp.text) $(targetId).value = resp.text;
    });
  } catch { /* page may not allow content scripts */ }
}

// ── extract rubric ──
async function extract() {
  clearError("guide-error");
  const activeTab = document.querySelector(".tab.active").dataset.tab;
  let body = {};
  if (activeTab === "url") {
    const url = $("guide-url").value.trim();
    if (!url) return showError("guide-error", "Paste a link to the guide.");
    body = { url };
  } else if (activeTab === "text") {
    const text = $("guide-text").value.trim();
    if (!text) return showError("guide-error", "Paste the guide text.");
    body = { text };
  } else {
    const file = $("guide-file").files[0];
    if (!file) return showError("guide-error", "Choose a file.");
    const b64 = await fileToBase64(file);
    body = { fileBase64: b64, mimetype: file.type, filename: file.name };
  }

  setLoading(true, "Reading the guide and building your rubric…");
  try {
    const data = await api("/extract", { method: "POST", body: JSON.stringify(body) });
    state.rubric = data.rubric;
    state.rubricId = data.rubric_id;
    await chrome.storage.local.set({ rubric: data.rubric, rubricId: data.rubric_id });
    renderRubric(data.rubric);
    goto("rubric-screen");
  } catch (e) {
    if (e.status === 429) return goto("upgrade-screen");
    showError("guide-error", e.message);
  } finally {
    setLoading(false);
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

// ── render + edit the rubric (the confirm-and-edit safety net) ──
function renderRubric(rubric) {
  // confidence notice
  const note = $("rubric-confidence");
  const conf = rubric.extraction_confidence;
  if (conf && conf !== "high") {
    note.textContent =
      (conf === "low"
        ? "Low confidence — this guide was vague. Please check every item carefully. "
        : "Medium confidence — a few items were inferred. ") + (rubric.notes_for_user || "");
    note.classList.remove("hidden");
    note.classList.toggle("low", conf === "low");
  } else {
    note.classList.add("hidden");
  }

  // hard requirements
  const hardList = $("hard-list");
  hardList.innerHTML = "";
  (rubric.hard_requirements || []).forEach((hr, i) => {
    hardList.appendChild(hardItemEl(hr, i));
  });
  hardList.appendChild(addBtn("Add a must-have", () => {
    rubric.hard_requirements = rubric.hard_requirements || [];
    const id = "HR" + (rubric.hard_requirements.length + 1);
    rubric.hard_requirements.push({ id, text: "", source_quote: "", type: "mandatory_section" });
    renderRubric(rubric);
  }));

  // scored criteria
  const scoredList = $("scored-list");
  scoredList.innerHTML = "";
  (rubric.scored_criteria || []).forEach((sc, i) => {
    scoredList.appendChild(scoredItemEl(sc, i));
  });
  scoredList.appendChild(addBtn("Add a criterion", () => {
    rubric.scored_criteria = rubric.scored_criteria || [];
    const id = "SC" + (rubric.scored_criteria.length + 1);
    rubric.scored_criteria.push({ id, name: "", description: "", weight: null, weight_source: "equal_default" });
    renderRubric(rubric);
  }));
}

function hardItemEl(hr, idx) {
  const wrap = document.createElement("div");
  wrap.className = "rubric-item";
  const ta = document.createElement("textarea");
  ta.value = hr.text || "";
  ta.placeholder = "Describe this must-have…";
  ta.addEventListener("input", () => { hr.text = ta.value; });
  const row = document.createElement("div");
  row.className = "item-row";
  const del = document.createElement("button");
  del.className = "link-btn del";
  del.textContent = "Remove";
  del.addEventListener("click", () => {
    state.rubric.hard_requirements.splice(idx, 1);
    renderRubric(state.rubric);
  });
  row.appendChild(del);
  wrap.appendChild(ta);
  wrap.appendChild(row);
  return wrap;
}

function scoredItemEl(sc, idx) {
  const wrap = document.createElement("div");
  wrap.className = "rubric-item";
  const name = document.createElement("input");
  name.value = sc.name || "";
  name.placeholder = "Criterion name (e.g. Technical approach)";
  name.addEventListener("input", () => { sc.name = name.value; });

  const desc = document.createElement("textarea");
  desc.value = sc.description || "";
  desc.placeholder = "What a strong answer covers…";
  desc.addEventListener("input", () => { sc.description = desc.value; });

  const row = document.createElement("div");
  row.className = "item-row";
  const wlabel = document.createElement("span");
  wlabel.style.fontSize = "12px";
  wlabel.style.color = "var(--muted)";
  wlabel.textContent = "Weight %";
  const weight = document.createElement("input");
  weight.className = "weight-input";
  weight.type = "number";
  weight.min = "0"; weight.max = "100";
  weight.value = sc.weight != null ? sc.weight : "";
  weight.placeholder = "auto";
  weight.addEventListener("input", () => {
    sc.weight = weight.value === "" ? null : Number(weight.value);
    sc.weight_source = weight.value === "" ? "equal_default" : "stated";
  });
  const del = document.createElement("button");
  del.className = "link-btn del";
  del.textContent = "Remove";
  del.style.marginLeft = "auto";
  del.addEventListener("click", () => {
    state.rubric.scored_criteria.splice(idx, 1);
    renderRubric(state.rubric);
  });
  row.appendChild(wlabel); row.appendChild(weight); row.appendChild(del);

  wrap.appendChild(name);
  wrap.appendChild(desc);
  wrap.appendChild(row);
  return wrap;
}

function addBtn(label, onClick) {
  const b = document.createElement("button");
  b.className = "addline";
  b.textContent = "+ " + label;
  b.addEventListener("click", onClick);
  return b;
}

// ── score the draft ──
async function score() {
  clearError("draft-error");
  const draft = $("draft-text").value.trim();
  if (!draft) return showError("draft-error", "Paste your draft to score it.");

  setLoading(true, "Scoring your draft against the rubric…");
  try {
    const data = await api("/score", {
      method: "POST",
      body: JSON.stringify({ rubric: state.rubric, rubric_id: state.rubricId, draft }),
    });
    renderResults(data.result);
    goto("results-screen");
  } catch (e) {
    if (e.status === 429) return goto("upgrade-screen");
    showError("draft-error", e.message);
  } finally {
    setLoading(false);
  }
}

// ── render results, including the delta vs last score ──
function renderResults(r) {
  const num = $("score-number");
  num.textContent = r.overall_score;
  // ring fill
  const ring = $("score-ring");
  const col = r.overall_score >= 75 ? "var(--green)" : r.overall_score >= 40 ? "var(--indigo)" : "var(--red)";
  ring.style.background = `conic-gradient(${col} ${r.overall_score}%, var(--indigo-soft) ${r.overall_score}%)`;

  // delta
  const delta = $("score-delta");
  if (state.lastScore != null) {
    const diff = r.overall_score - state.lastScore;
    delta.textContent = (diff >= 0 ? "▲ +" : "▼ ") + diff + " since last check";
    delta.className = "delta " + (diff >= 0 ? "up" : "down");
    delta.classList.remove("hidden");
  } else {
    delta.classList.add("hidden");
  }
  state.lastScore = r.overall_score;

  $("verdict").textContent = r.verdict || "";

  // disqualifying gaps
  const dqBlock = $("dq-block");
  const dqList = $("dq-list");
  dqList.innerHTML = "";
  if (r.disqualifying_gaps && r.disqualifying_gaps.length) {
    r.disqualifying_gaps.forEach((g) => {
      const el = document.createElement("div");
      el.className = "dq-item";
      el.innerHTML = `<div class="dq-text">${escapeHtml(g.text)}</div><div class="dq-fix">${escapeHtml(g.fix || "")}</div>`;
      dqList.appendChild(el);
    });
    dqBlock.classList.remove("hidden");
  } else {
    dqBlock.classList.add("hidden");
  }

  // priorities
  const pBlock = $("priorities-block");
  const pList = $("priorities-list");
  pList.innerHTML = "";
  if (r.top_priorities && r.top_priorities.length) {
    r.top_priorities.forEach((p) => {
      const li = document.createElement("li");
      li.textContent = p;
      pList.appendChild(li);
    });
    pBlock.classList.remove("hidden");
  } else {
    pBlock.classList.add("hidden");
  }

  // constraint line
  const cc = r.constraint_check || {};
  const cLine = $("constraint-line");
  if (cc.word_limit) {
    cLine.textContent = `${cc.word_count} / ${cc.word_limit} words`;
    cLine.className = "constraint" + (cc.within_limit ? "" : " over");
  } else {
    cLine.textContent = `${cc.word_count} words`;
    cLine.className = "constraint";
  }

  // criteria
  const cList = $("criteria-list");
  cList.innerHTML = "";
  (r.criteria_results || []).forEach((c) => {
    const el = document.createElement("div");
    el.className = "crit";
    el.innerHTML = `
      <div class="crit-head">
        <span class="crit-name">${escapeHtml(c.name || c.id)}</span>
        <span class="pill ${c.status}">${c.status} · ${c.score}</span>
      </div>
      <div class="crit-reason">${escapeHtml(c.reason || "")}</div>
      ${c.fix ? `<div class="crit-fix"><b>Fix:</b> ${escapeHtml(c.fix)}</div>` : ""}
    `;
    cList.appendChild(el);
  });
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (m) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// ── wire up buttons ──
$("login-btn").addEventListener("click", () => doAuth("login"));
$("signup-btn").addEventListener("click", () => doAuth("signup"));
$("signout-btn").addEventListener("click", signOut);
$("grab-selection").addEventListener("click", () => grabSelection("guide-text"));
$("grab-draft-selection").addEventListener("click", () => grabSelection("draft-text"));
$("extract-btn").addEventListener("click", extract);
$("back-to-guide").addEventListener("click", () => goto("guide-screen"));
$("rubric-continue").addEventListener("click", () => goto("draft-screen"));
$("back-to-rubric").addEventListener("click", () => goto("rubric-screen"));
$("score-btn").addEventListener("click", score);
$("rescore-btn").addEventListener("click", () => goto("draft-screen"));
$("new-guide-btn").addEventListener("click", () => {
  state.lastScore = null;
  goto("guide-screen");
});
$("upgrade-btn").addEventListener("click", () => chrome.tabs.create({ url: CONFIG.CHECKOUT_URL }));
$("upgrade-back").addEventListener("click", () => goto("guide-screen"));

// ── boot: restore session ──
(async function boot() {
  const stored = await chrome.storage.local.get(["token", "rubric", "rubricId"]);
  if (stored.token) {
    state.token = stored.token;
    try {
      const me = await api("/auth/me");
      state.plan = me.plan;
      updatePlanBadge();
      show("signout-btn");
      if (stored.rubric) {
        state.rubric = stored.rubric;
        state.rubricId = stored.rubricId;
      }
      goto("guide-screen");
    } catch {
      goto("auth-screen");
    }
  } else {
    goto("auth-screen");
  }
})();
