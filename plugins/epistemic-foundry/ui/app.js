"use strict";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const T = {
  status: { RUNNING: "응답 대기", DONE: "응답 저장", FAILED: "실행 오류", STALLED: "프로세스 종료", PLANNED: "대기", UNKNOWN: "상태 미확인" },
  run: { RUNNING: "실행 중", COMPLETED: "실행 완료", PARTIAL: "중단", FAILED: "실패", SOURCE_CONTEXT: "원문 재독", NO_NEW_EVIDENCE: "추가 근거 없음", PLANNING: "다음 행동 선택 중", STOPPED: "연구 선택으로 종료" },
  action: { REVISE: "가설 수정", REREAD: "원문 재독 후 수정", STOP: "이번 연구 종료" },
  decisionPhase: { PLANNING: "선택 중", READING: "원문 읽는 중", READY: "가설 수정 준비", COMPLETED: "선택한 단계 저장", STOPPED: "종료 선택" },
  arm: { baseline: "기존 방식", improved: "재귀 개선", ablation: "피드백 제외", research: "연구", proposal: "단일 후속 제안", continuation: "연구 분기" },
  outcome: { CONSISTENT: "일치", CONTRADICTED: "불일치", NOT_TESTED: "미관측" },
  outcomeLong: { CONSISTENT: "이 대조 범위에서 일치", CONTRADICTED: "이 대조 범위에서 불일치", NOT_TESTED: "이 대조 범위에 필요한 관측 없음" },
  comparability: { COMPARABLE: "조건 비교 가능", PARTIAL: "조건 일부 일치", INCOMPARABLE: "조건 비교 불가", UNKNOWN: "비교 가능성 미상" },
  discriminates: { YES: "가설을 구분함", NO: "공유 예측, 구분 못 함", UNASSESSED: "판별 미평가" },
  insight: { SUPPORTED_CONNECTION: "근거 있는 연결", HYPOTHESIS: "가설", UNRESOLVED: "미해결" },
  phase: { proposal: "가설 제안", cross: "상호 검토" },
  sourcePhase: { SEARCHING: "원문에서 문단을 찾는 중", INTERPRETING: "찾은 문단을 읽는 중", READY: "재독한 원문을 반영함", NO_NEW_EVIDENCE: "재독 종료 · 추가 근거 없음" },
  sourceAttempt: { RUNNING: "읽는 중", SUCCEEDED: "읽기 완료", FAILED: "읽기 실패", UNKNOWN: "상태 미확인", STALLED: "프로세스 종료" },
  stopReason: {
    NO_REQUESTS: "이번 검토에서 다시 읽어달라는 요청이 없었습니다.",
    NO_LITERAL_MATCH: "요청한 문구가 포함된 대목을 지정한 문서에서 찾지 못했습니다. 문구를 바꾸면 찾을 수 있습니다.",
    DUPLICATE_ONLY: "찾은 문단이 이미 저장된 발췌와 같아 새로 추가할 것이 없었습니다.",
    NO_ADMISSIBLE_ADDITIONS: "찾은 문단 중 근거 카드로 추가할 수 있는 것이 없었습니다.",
    CONTEXT_BUDGET: "찾은 문단 전체가 한 번에 읽을 수 있는 분량을 넘어 이번에는 반영하지 않았습니다.",
    EVIDENCE_CAPACITY: "저장할 수 있는 근거 카드가 이미 가득 차 이번에는 원문을 찾지 않았습니다.",
    READING_BUDGET: "정해 둔 읽기 횟수에 도달했습니다. 남은 요청은 아직 실행하지 않았습니다.",
    REPEATED_REQUESTS: "같은 문서에 대한 같은 질의가 반복되어 읽기를 멈췄습니다.",
    NO_FOLLOWUP: "읽기 모델이 이번 재독에서 추가 질의를 제안하지 않았습니다.",
    ADDITION_BUDGET: "이번 분기에 추가할 수 있는 근거 카드 한도에 도달했습니다.",
  },
  failure: {
    "ProviderInvocationError:PROVIDER_USAGE_LIMIT": "모델 사용량 한도로 호출이 거절되었습니다.",
    "ProviderInvocationError:PROVIDER_STREAM_INCOMPLETE": "응답 스트림이 도중에 끊겼습니다 (프록시 또는 업스트림 오류).",
    "ProviderInvocationError:PROVIDER_INVOCATION_FAILED": "모델 프로세스가 결과 없이 종료되었습니다.",
    "ProviderInvocationError:PROVIDER_AUTHENTICATION_REQUIRED": "모델 계정 인증이 필요합니다.",
    "ProviderInvocationError:OCX_ROUTE_UNAVAILABLE": "OCX 경로를 찾을 수 없습니다.",
    "EvolutionDriverError:LITERATURE_COMPARISON_INVALID": "모델은 응답했지만 문헌 대조 표기 규칙(미관측이면 판별 미평가)을 어겨 저장하지 않았습니다.",
  },
};
const S = { runs: [], name: null, doc: null, version: null, steps: [], sel: null, selType: null, hist: [], filter: null, busy: false, clock: 0, request: 0, connected: false, returnFocus: null, mapPaper: null, mapGeneration: null, allPapers: false, conclusionStep: null };
const fetchJSON = async (u) => { const r = await fetch(u, { cache: "no-store" }); if (!r.ok) throw new Error(String(r.status)); return r.json(); };
const armOrder = (a) => ({ baseline: 0, improved: 1, ablation: 2 }[a] ?? 9);
const docName = (name) => (name || "").replace(/\.json$/, "");
const other = (l) => l === "codex" ? "claude" : "codex";
const short = (m) => (m || "").replace(/^claude-/, "");
const stepAt = (g, phase, lane) => S.steps.find(s => s.generation === g && s.phase === phase && s.lane === lane);
const isSingle = (d = S.doc) => d?.document_kind === "single_proposal";
const sourceContext = (d = S.doc) => d?.source_context || null;
/* A reread is its own step: it never becomes a proposal, a review, or an automatic completion. */
const sourceDone = (sc) => sc?.phase === "READY" || sc?.phase === "NO_NEW_EVIDENCE";
const runActive = (d) => ["RUNNING", "SOURCE_CONTEXT", "PLANNING"].includes(d.status);
const runDot = (d) => ["PARTIAL", "FAILED"].includes(d.status) || d.failed_steps ? "FAILED" : runActive(d) ? (d.process_state === "STOPPED" ? "STALLED" : d.process_state === "UNKNOWN" ? "UNKNOWN" : "RUNNING") : d.status === "NO_NEW_EVIDENCE" ? "NO_NEW_EVIDENCE" : d.status === "COMPLETED" ? "DONE" : "PLANNED";
const sourceRequests = (sc) => (sc?.requests || []);
const searchResultFor = (sc, index) => (sc?.search_results || []).find(r => r.request_index === index) || null;
const matchesFor = (sc, result) => (result?.match_indices || []).map(i => (sc?.matches || [])[i]).filter(Boolean);
const paperOf = (path) => (path || "").replace(/^docs\/papers\//, "").replace(/\/text\.md$/, "");
const generationsShown = () => [...new Set(S.steps.map(s => s.generation))].sort((a, b) => a - b);
const isFinalGeneration = (g) => S.doc.status === "COMPLETED" && g === generationsShown().at(-1);
const runProgress = (d) => ["SOURCE_CONTEXT", "NO_NEW_EVIDENCE", "PLANNING", "STOPPED"].includes(d.status) ? T.run[d.status] : isSingle(d) ? (d.status === "COMPLETED" ? "응답 저장" : d.status === "RUNNING" && d.process_state === "UNKNOWN" ? "상태 미확인" : T.run[d.status] || d.status) : d.completed_generations + "/" + d.generations;
const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
const dur = (a, b) => { if (!a || !b) return ""; const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000)); return s >= 60 ? Math.floor(s / 60) + "분 " + (s % 60) + "초" : s + "초"; };
const elapsed = (a) => dur(a, new Date(Date.now() + S.clock).toISOString());
const claimById = (id) => S.doc.claims.find(c => c.claim_id === id);
const firstSentence = (t) => { const m = (t || "").match(/^[^.。!?\n]{10,200}[.。!?]/); return m ? m[0] : (t || "").slice(0, 140); };

/* ---------- polling ---------- */
async function poll() {
  if (S.busy) return; S.busy = true;
  try {
    const { runs, server_time } = await fetchJSON("/api/runs");
    S.clock = new Date(server_time).getTime() - Date.now();
    if (JSON.stringify(runs) !== JSON.stringify(S.runs)) { S.runs = runs; renderRuns(); }
    if (!S.name && runs.length) {
      const named = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("run");
      const recent = runs.slice().sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0));
      const initial = runs.find(r => r.name === named) || recent.find(r => runActive(r) && r.process_state === "ALIVE") || recent[0];
      await selectRun(initial.name);
    }
    else if (S.name) await loadRun(S.name, !S.doc);
    conn(true);
  } catch { conn(false); } finally { S.busy = false; }
}
function groupRuns() { const m = new Map(); for (const r of S.runs) { if (!m.has(r.case)) m.set(r.case, { case: r.case, question: r.question, items: [] }); m.get(r.case).items.push(r); } for (const g of m.values()) g.items.sort((a, b) => armOrder(a.arm) - armOrder(b.arm)); return [...m.values()]; }
async function selectRun(name) {
  if (!S.runs.some(r => r.name === name)) return;
  closeDetail(); S.name = name; S.doc = null; S.steps = []; S.version = null; S.filter = null;
  S.mapPaper = null; S.mapGeneration = null; S.allPapers = false;
  S.conclusionStep = null; $("execution-details").open = false; $("evidence-details").open = false;
  if (typeof window !== "undefined") { const url = new URL(window.location.href); url.searchParams.set("run", name); window.history.replaceState(null, "", url); }
  $("copy").disabled = true; $("question").textContent = "연구 기록을 불러오는 중…";
  for (const id of ["steps-body", "claims-body", "flow", "run-facts", "steps-meta", "claims-meta", "run-pill", "conclusion-guide", "conclusion-current", "conclusion-path"]) $(id).replaceChildren();
  $("branch-memo").hidden = true;
  $("alert").hidden = true; renderRuns(); renderFilter();
  try { await loadRun(name, true); } catch { conn(false); }
}
async function loadRun(name, first) {
  const request = ++S.request;
  const doc = await fetchJSON("/api/runs/" + encodeURIComponent(name));
  if (request !== S.request || name !== S.name || doc.name !== name) return;
  receive(doc, first); conn(true);
}
function receive(doc, first) {
  const v = JSON.stringify([doc.updated_at, doc.provider_calls, doc.status, doc.process_state, doc.interpretation, doc.population, doc.source_context, doc.source_context_history, doc.research_decisions, doc.steps.map(s => s.status + (s.attempts?.length || 0))]);
  if (!first && v === S.version) return;
  S.doc = doc; S.version = v; S.steps = doc.steps;
  $("copy").disabled = false;
  renderHeader(); renderSteps(); renderClaims();
  if (first) closeDetail();
  else if (S.sel) renderDetail(true);
}

/* ---------- sidebar ---------- */
function renderRuns() {
  const box = $("run-list"); box.replaceChildren();
  const picker = $("run-select"); picker.replaceChildren();
  for (const g of groupRuns()) {
    const opts = el("optgroup"); opts.label = g.question;
    const grp = el("div", "run-group"); grp.append(el("div", "run-q", g.question)); grp.title = g.question;
    // Same case and arm can hold several saved documents; the file name is what tells them apart.
    for (const r of g.items) {
      const b = el("button", "run-item" + (r.name === S.name ? " active" : "")); b.title = r.name;
      const st = runDot(r);
      const label = el("span", "run-label"); label.append(el("b", null, docName(r.name)), el("span", "run-arm", T.arm[r.arm] || r.arm));
      b.append(el("i", "dot " + st), label, el("span", "n", runProgress(r)));
      b.onclick = () => selectRun(r.name); grp.append(b);
      const opt = el("option", null, docName(r.name) + " · " + (T.arm[r.arm] || r.arm) + " · " + runProgress(r)); opt.value = r.name; opt.selected = r.name === S.name; opts.append(opt);
    }
    box.append(grp);
    picker.append(opts);
  }
}
function conn(ok) { S.connected = ok; for (const id of ["conn", "mobile-conn"]) $(id).replaceChildren(el("i", "dot " + (ok ? "RUNNING" : "FAILED")), el("span", null, ok ? "로컬 모니터, 2초마다 갱신" : "연결 끊김 · 마지막 수신 기록입니다")); }

/* ---------- header ---------- */
function renderHeader() {
  const d = S.doc; const sc = sourceContext(); const stalled = runActive(d) && d.process_state === "STOPPED";
  const unknown = runActive(d) && d.process_state === "UNKNOWN";
  $("question").textContent = firstSentence(d.question);
  $("full-question-text").textContent = d.question;
  $("full-question").hidden = $("question").textContent === d.question;
  const pill = $("run-pill"); const shownStatus = stalled ? "STALLED" : unknown ? "UNKNOWN" : d.status; pill.className = "pill " + shownStatus; pill.replaceChildren(el("i", "dot " + runDot(d)), el("span", null, stalled ? "프로세스 종료" : unknown ? "상태 미확인" : T.run[d.status] || d.status));
  const f = $("run-facts"); f.replaceChildren();
  const fact = (k, v) => { const s = el("span"); s.append(document.createTextNode(k + " "), el("b", null, v)); return s; };
  const callAttempts = fact("호출 시도", d.provider_calls + "회"); callAttempts.title = "실행 전 예약을 포함한 시도 수입니다. 저장 오류로 실행되지 않은 예약이 포함될 수 있으며, 성공한 응답 수와 다릅니다.";
  f.append(fact("방식", T.arm[d.arm] || d.arm), isSingle(d) ? fact("제안", "1건 · 상호 검토 기록 없음") : fact("세대", d.completed_generations + " / " + d.generations), callAttempts, fact("원문 발췌", d.claims.length + "건"));
  for (const lane of Object.keys(d.models)) { const s = el("span", "lane"); s.append(el("i", lane), el("b", null, d.models[lane])); f.append(s); }
  if (isSingle(d) && d.parent_proposal) f.append(fact("부모 제안", d.parent_proposal));
  if (d.continuation) {
    f.append(fact("분기 원본", d.continuation.source_run_id));
    const changes = d.continuation.evidence_changes;
    f.append(fact("근거 변경", "추가 " + changes.added.length + " · 카드 수정 " + changes.changed.length + " · 제외 " + changes.removed.length));
  }
  if (d.literature_feedback === false) f.append(fact("문헌 피드백", "제외"));
  if (d.adaptive_research) f.append(fact("진행", "근거와 검토를 보고 다음 행동 선택"));
  f.append(fact("갱신", fmtTime(d.updated_at)));
  if (sc) {
    const b = el("button", "source-open", (T.sourcePhase[sc.phase] || "원문 재독") + " · 상세 보기");
    b.id = "source-open"; b.onclick = () => select("source_context", "source"); f.append(b);
  }
  const memo = $("branch-memo"), memoText = $("branch-memo-text");
  const reason = typeof d.continuation?.reason === "string" ? d.continuation.reason : "";
  if (memo.dataset.run !== d.name) {
    memo.open = false; memoText.scrollTop = 0; memo.dataset.run = d.name;
  }
  memo.hidden = !reason.trim();
  if (memoText.textContent !== reason) memoText.textContent = reason;
  const a = $("alert"); a.className = "alert"; a.hidden = true;
  if (stalled) { a.hidden = false; a.textContent = sc && !sourceDone(sc) ? "원문 재독 프로세스가 종료되었습니다. 상세 보기에서 마지막 저장 상태를 확인하고 같은 출력 파일로 재개할 수 있습니다." : isSingle(d) ? "제안 프로세스가 종료되었습니다. 저장된 요청과 오류를 확인하세요." : "연구 프로세스가 종료되었습니다. 저장된 응답은 남아 있습니다. 같은 입력으로 재개하면 빠진 단계만 다시 호출합니다."; }
  else if (d.status === "PARTIAL") { a.hidden = false; a.classList.add("bad"); a.textContent = sc && !sourceDone(sc) ? "원문 재독 중 오류가 발생했습니다. 상세 보기에서 원인을 확인하세요. 읽기 오류는 근거가 없다는 뜻이 아닙니다." : "일부 모델 호출이 실패해 세대가 닫히지 않았습니다. 실패 행을 열면 원인이 보입니다. 실행 오류는 문헌 근거 부족과 다릅니다."; }
  else if (unknown) { a.hidden = false; a.textContent = "현재 프로세스 상태를 확인할 수 없습니다. 저장된 실행 상태를 표시하고 있습니다."; }
  else if (d.status === "NO_NEW_EVIDENCE") { a.hidden = false; a.textContent = (T.stopReason[sc?.stop_reason] || "이번 재독에서 근거를 추가하지 않았습니다.") + " 논문 전체에 근거가 없거나 연구 질문이 해결됐다는 뜻은 아닙니다."; }
  else if (d.status === "STOPPED") { a.hidden = false; a.textContent = (d.stop_reason || "모델이 이번 실행을 종료하기로 선택했습니다.") + " 저장된 가설과 검토는 남아 있으며, 이 선택은 가설의 입증이나 문헌 전체 검토의 완료를 뜻하지 않습니다."; }
}

/* ---------- steps table ---------- */
function genStatus(g) { const st = S.steps.filter(s => s.generation === g); if (st.every(s => s.status === "DONE")) return "DONE"; if (st.some(s => s.status === "FAILED")) return "FAILED"; if (st.some(s => s.status === "STALLED")) return "STALLED"; if (st.some(s => s.status === "RUNNING")) return "RUNNING"; if (st.some(s => s.status === "UNKNOWN")) return "UNKNOWN"; if (st.some(s => s.status === "DONE")) return "PARTIAL"; return "PLANNED"; }
const genLabel = { DONE: "완료", FAILED: "오류로 중단", STALLED: "프로세스 종료", RUNNING: "진행 중", UNKNOWN: "상태 미확인", PARTIAL: "부분 저장", PLANNED: "대기" };

/* Reading order follows saved parents, not model lane or a guessed semantic diff. */
const verdictText = { ENTAILED: "논리적으로 도출됨", SUPPORTED: "지지된다고 판단", CONDITIONAL: "조건부 해석", MIXED: "근거가 엇갈림", CONTRADICTED: "반박된다고 판단", UNDERDETERMINED: "아직 판별 못 함", UNTESTABLE: "현재 검정 불가" };
const laneName = lane => lane === "codex" ? "Codex" : lane === "claude" ? "Claude" : lane;
function candidateFor(step) { return Object.entries(S.doc.population || {}).find(([, c]) => c.generation === step.generation && c.lane === step.lane && (!c.source_run_id || c.source_run_id === S.doc.run_id)); }
function stepForCandidate(id) { const p = S.doc.population?.[id]; return p && (!p.source_run_id || p.source_run_id === S.doc.run_id) ? stepAt(p.generation, "proposal", p.lane) : null; }
function conclusionPath(step) {
  const path = [], seen = new Set(); let current = step;
  while (current) {
    const entry = candidateFor(current), id = entry?.[0] || current.id;
    if (seen.has(id)) break; seen.add(id); path.unshift({id, step: current, meta: entry?.[1]});
    const parents = entry?.[1]?.parent_ids || [];
    if (parents.length !== 1) { if (parents.length) path[0].multipleParents = parents; break; }
    const parentId = parents[0], parentStep = stepForCandidate(parentId);
    if (!parentStep?.content) { path.unshift({id: parentId, meta: S.doc.population?.[parentId]}); break; }
    current = parentStep;
  }
  return path;
}
function explanationExcerpt(text) {
  const clean = (text || "").replace(/^(?:명시적(?: 부모)? 변이|반증 가능한 통합 가설)[:：]\s*/, "").replace(/^부모 기전의 명시적 변이[.。]\s*/, "");
  const sentences = clean.split(/(?<=[.。!?])\s+|\n\n+/).filter(Boolean);
  return sentences.slice(0, 2).join(" ");
}
function ancestorButton(id, meta) {
  const local = stepForCandidate(id), origin = meta?.source_run_id || S.doc.continuation?.source_run_id;
  const source = S.runs.find(r => r.run_id === origin), label = meta ? (meta.generation + 1) + "세대 · " + laneName(meta.lane) : "앞선 가설";
  const b = el("button", "conclusion-link", label + (local ? " 설명 열기" : " · 이전 연구 열기"));
  b.disabled = !local && !source;
  b.onclick = async () => { if (local) select(local.id, "step"); else if (source) { await selectRun(source.name); const target = meta ? stepAt(meta.generation, "proposal", meta.lane) : null; if (target) select(target.id, "step"); } };
  return b;
}
function renderConclusions() {
  const d = S.doc, guide = $("conclusion-guide"), currentBox = $("conclusion-current"), pathBox = $("conclusion-path");
  guide.replaceChildren(); currentBox.replaceChildren(); pathBox.replaceChildren();
  const prose = typeof d.interpretation === "string" ? d.interpretation.trim() : "";
  const authored = prose && !prose.startsWith("Retrospective, model-assessed literature reasoning;");
  if (authored) {
    const paragraphs = prose.split(/\n\s*\n/).filter(Boolean);
    guide.append(el("span", "guide-label", "핵심 해설"), el("p", "conclusion-lead", paragraphs[0]));
    const trail = el("div", "guide-trail");
    paragraphs.slice(1).forEach((p, i) => { const part = el("div", "guide-paragraph"); part.append(el("span", "guide-number", String(i + 1).padStart(2, "0")), el("p", null, p)); trail.append(part); });
    guide.append(trail);
  } else guide.append(el("p", "conclusion-lead", "현재 저장된 설명과, 그 설명이 이어받은 가설을 함께 살펴봅니다."));
  const proposals = S.steps.filter(s => s.phase === "proposal" && s.status === "DONE" && s.content);
  const latestGeneration = proposals.length ? Math.max(...proposals.map(s => s.generation)) : null;
  const latest = proposals.filter(s => s.generation === latestGeneration);
  if (!latest.some(s => s.id === S.conclusionStep)) S.conclusionStep = latest[0]?.id || null;
  $("conclusion-state").textContent = latest.length ? (latestGeneration + 1) + "세대 · 아래 판정은 각 모델의 해석" : "아직 제안이 저장되지 않았습니다";
  for (const s of latest) {
    const card = el("article", "conclusion-candidate " + s.lane + (s.id === S.conclusionStep ? " active" : "")); card.dataset.conclusionStep = s.id;
    const title = el("div", "conclusion-candidate-head"); title.append(el("b", null, laneName(s.lane) + "의 설명"), el("span", "conclusion-verdict", verdictText[s.content.verdict_candidate] || "판정 미기록"));
    card.append(title, el("p", "conclusion-excerpt", explanationExcerpt(s.content.mechanism)));
    const actions = el("div", "conclusion-actions"), choose = el("button", "conclusion-choice", s.id === S.conclusionStep ? "이 설명의 변화 표시 중" : "이 설명의 변화 보기");
    choose.setAttribute("aria-pressed", String(s.id === S.conclusionStep)); choose.onclick = () => { S.conclusionStep = s.id; renderConclusions(); };
    const full = el("button", "conclusion-link", "전체 설명과 반론"); full.onclick = () => select(s.id, "step"); actions.append(choose, full); card.append(actions); currentBox.append(card);
  }
  if (!latest.length) { currentBox.append(el("p", "conclusion-empty", sourceContext() ? "원문을 읽는 단계입니다. 현재 결과를 확인하려면 아래의 원문 재탐색 기록을 여세요." : "가설 응답이 저장되면 현재 설명과 변화 경로가 나타납니다.")); return; }
  const selected = latest.find(s => s.id === S.conclusionStep), path = conclusionPath(selected);
  path.forEach((item, index) => {
    const row = el("article", "conclusion-milestone" + (item.step?.id === selected.id ? " current" : "")); row.dataset.candidateId = item.id;
    row.append(el("span", "milestone-dot", String(index + 1)));
    const content = el("div", "milestone-content");
    if (!item.step) {
      content.append(el("span", "milestone-label", "이전 연구에서 이어온 설명"), ancestorButton(item.id, item.meta));
      if (!item.meta) content.append(el("p", "muted", "이 기록에 부모 내용이 포함되지 않았습니다."));
    } else {
      const s = item.step, b = s.content;
      content.append(el("span", "milestone-label", (s.id === selected.id ? "현재 제안" : "이어간 설명") + " · " + (s.generation + 1) + "세대 · " + laneName(s.lane)), el("p", "milestone-excerpt", explanationExcerpt(b.mechanism)));
      const actions = el("div", "conclusion-actions"), open = el("button", "conclusion-link", "이때의 설명과 검토"); open.onclick = () => select(s.id, "step"); actions.append(open);
      const decision = d.research_decisions?.find(x => x.generation === s.generation && x.decision?.parent_candidate_id === item.meta?.parent_ids?.[0]);
      if (decision) { const why = el("button", "conclusion-link", "이 방향을 택한 이유"); why.onclick = () => select(String(decision.generation), "decision"); actions.append(why); }
      content.append(actions);
      if (s.id === selected.id) {
        const limit = el("div", "conclusion-limit"); limit.append(el("b", null, "아직 넘어야 할 반론"), el("p", null, explanationExcerpt(b.strongest_counterargument || b.missing_evidence?.[0] || "")));
        const peer = stepAt(s.generation, "cross", other(s.lane));
        if (peer?.content) { const review = el("button", "conclusion-link", laneName(peer.lane) + "가 이 설명에 남긴 검토"); review.onclick = () => select(peer.id, "step"); limit.append(review); limit.append(el("span", "muted", "검토가 저장된 뒤 이 제안 자체는 아직 수정되지 않았습니다.")); }
        else limit.append(el("span", "muted", "이 제안에 대한 상대 검토가 아직 없습니다."));
        content.append(limit);
      }
    }
    if (item.multipleParents) content.append(el("p", "muted", "부모가 여러 개여서 하나의 경로로 합치지 않았습니다."));
    row.append(content); pathBox.append(row);
  });
}
function cites(step, id) { const c = step.content; if (!c) return false; if (step.phase === "proposal") return (c.evidence_links || []).includes(id); return [...(c.literature_tests || []), ...(c.insights || []), ...(c.objections || [])].some(r => (r.evidence_links || []).includes(id)); }
function citationCounts() { return new Map(S.doc.claims.map(c => [c.claim_id, S.steps.filter(s => cites(s, c.claim_id)).length])); }

/* Research map derives only saved document relationships; it does not score evidence. */
function paperGroups() {
  const groups = new Map(), documents = [...(S.doc?.source_context_history || []).flatMap(c => c.documents || []), ...(sourceContext()?.documents || [])];
  for (const claim of S.doc?.claims || []) {
    const path = (claim.source_locator?.path || claim.paper_id || "").replace(/\\/g, "/");
    const doc = documents.find(d => [d.path, d.original_path].some(p => p?.replace(/\\/g, "/") === path));
    const doi = (claim.source_document?.doi || doc?.doi || "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").trim().toLowerCase();
    const key = doi ? "doi:" + doi : "path:" + path;
    const bits = path.split("/"), slug = /^(text|article)\.(md|txt)$/i.test(bits.at(-1)) ? bits.at(-2) : bits.at(-1);
    const title = claim.source_document?.title || doc?.title || (slug || claim.claim_id).replace(/_/g, " ").replace(/\.(md|txt)$/i, "");
    if (!groups.has(key)) groups.set(key, {key, title, doi, claims: [], documents: [], paths: []});
    const group = groups.get(key); group.claims.push(claim);
    if (doc && !group.documents.includes(doc)) group.documents.push(doc);
    if (!group.paths.includes(path)) group.paths.push(path);
  }
  return [...groups.values()];
}
function mapRelatedStep(step) {
  if (S.mapPaper) { const group = paperGroups().find(p => p.key === S.mapPaper); return !group || group.claims.some(c => cites(step, c.claim_id)); }
  return !S.filter || cites(step, S.filter);
}
function focusPaper(key) { S.mapPaper = key; S.filter = null; select(key, "paper"); }
function renderResearchMap() {
  const d = S.doc; if (!d) return;
  const sc = sourceContext(), active = S.steps.find(s => ["RUNNING", "FAILED", "STALLED", "UNKNOWN"].includes(s.status));
  const status = $("map-status"); status.replaceChildren();
  const lead = el("div", "map-status-lead"); lead.append(el("i", "dot " + runDot(d)));
  let title = "이 분기의 모델 응답이 저장되었습니다", detail = "노드를 선택해 무엇이 달라졌고 어떤 근거가 쓰였는지 살펴보세요.";
  if (sc && !sourceDone(sc)) { title = T.sourcePhase[sc.phase] || "원문을 다시 읽고 있습니다"; detail = sc.failure_detail || sc.requests?.[sc.batches?.[sc.active_batch]?.request_indices?.[0] ?? 0]?.purpose || "저장된 읽기 요청을 따라 원문을 확인합니다."; }
  else if (active) { title = (active.generation + 1) + "세대 · " + short(active.model_id) + " · " + T.phase[active.phase]; detail = active.status === "RUNNING" ? "앞서 저장한 가설과 근거를 바탕으로 응답을 기다리고 있습니다." : (T.status[active.status] || active.status) + " — 해당 노드에서 저장된 시도와 원인을 확인할 수 있습니다."; }
  else if (d.status === "NO_NEW_EVIDENCE") { title = "읽기를 마쳤지만 새 근거는 추가하지 않았습니다"; detail = T.stopReason[sc?.stop_reason] || "미해결 사항이 읽기 기록에 남아 있습니다."; }
  else if (d.status !== "COMPLETED") { title = T.run[d.status] || d.status; detail = "마지막으로 저장된 진행 상태입니다."; }
  if (runActive(d) && d.process_state === "STOPPED") { title = "실행이 멈췄습니다 · 저장된 작업은 남아 있습니다"; }
  if (runActive(d) && d.process_state === "UNKNOWN") { title = "실행 상태 미확인 · 마지막 저장 기록"; }
  const copy = el("div"); copy.append(el("b", null, title), el("p", null, detail)); lead.append(copy); status.append(lead);
  const lineage = $("map-lineage"); lineage.replaceChildren();
  if (d.continuation?.source_run_id) {
    const parent = S.runs.find(r => r.run_id === d.continuation.source_run_id);
    const b = el("button", "lineage-link", "↳ " + d.continuation.source_run_id); b.title = "이전 분기";
    b.onclick = () => { if (parent) selectRun(parent.name); else { $("branch-memo").open = true; $("branch-memo")?.scrollIntoView?.({block: "nearest"}); } };
    lineage.append(b, el("span", "lineage-arrow", "→"));
  } else lineage.append(el("span", "muted", "공급된 문헌에서 출발"), el("span", "lineage-arrow", "→"));
  lineage.append(el("b", "lineage-current", docName(d.name)));
  for (const child of S.runs.filter(r => d.run_id && r.parent_run_id === d.run_id)) { const b = el("button", "lineage-link", docName(child.name)); b.onclick = () => selectRun(child.name); lineage.append(el("span", "lineage-arrow", "→"), b); }

  const groups = paperGroups(), paperBox = $("paper-map"); paperBox.replaceChildren();
  $("papers-meta").textContent = groups.length ? groups.length + "개 출처 묶음" : "";
  const selectedStep = S.selType === "step" ? S.steps.find(s => s.id === S.sel) : null;
  const selectedClaims = selectedStep ? (d.claims || []).filter(c => cites(selectedStep, c.claim_id)).map(c => c.claim_id) : [];
  const added = new Set(sc?.added_claim_ids || d.continuation?.evidence_changes?.added || []);
  const pending = [...(sc?.pending_requests || []), ...(sc && !sourceDone(sc) ? sc.requests || [] : [])];
  const requested = group => group.claims.some(c => pending.some(r => r.claim_id === c.claim_id));
  const ordered = groups.slice().sort((a, b) => Number(b.key === S.mapPaper) - Number(a.key === S.mapPaper) || Number(requested(b)) - Number(requested(a)) || Number(b.claims.some(c => added.has(c.claim_id))) - Number(a.claims.some(c => added.has(c.claim_id))));
  for (const group of (S.allPapers ? ordered : ordered.slice(0, 4))) {
    const ids = group.claims.map(c => c.claim_id), node = el("button", "paper-node"); node.dataset.paper = group.key;
    node.classList.toggle("selected", group.key === S.mapPaper); node.classList.toggle("dim", !!selectedStep && !ids.some(id => selectedClaims.includes(id)));
    node.setAttribute("aria-pressed", String(group.key === S.mapPaper)); node.title = group.title;
    const tag = group.documents.some(doc => doc.scope === "FULL_TEXT") ? "원문 텍스트" : "지정 자료";
    const top = el("span", "paper-node-top"); top.append(el("span", "paper-icon", "▤"), el("span", "muted", tag));
    if (ids.some(id => added.has(id))) top.append(el("span", "map-tag fresh", "새 근거"));
    else if (pending.some(r => ids.includes(r.claim_id))) top.append(el("span", "map-tag pending", "읽기 요청"));
    node.append(top, el("b", null, group.title));
    const used = S.steps.filter(s => ids.some(id => cites(s, id)));
    node.append(el("span", "paper-caption", ids.length + "개 발췌 · " + (used.length ? "가설·검토 " + used.length + "곳에서 인용" : "현재 단계의 인용 기록 없음")));
    node.onclick = () => focusPaper(group.key); paperBox.append(node);
  }
  if (ordered.length > 4) { const more = el("button", "map-more", S.allPapers ? "핵심 출처만 보기" : "나머지 " + (ordered.length - 4) + "개 출처 펼치기"); more.onclick = () => { S.allPapers = !S.allPapers; renderResearchMap(); }; paperBox.append(more); }
  if (!groups.length) paperBox.append(el("p", "map-empty", "이 기록에는 근거 카드가 없습니다."));
  $("map-reset").hidden = !S.mapPaper && !S.filter && S.selType !== "step";

  const reading = $("map-reading"); reading.replaceChildren();
  renderDecisions(reading);
  const history = S.doc.source_context_history || [];
  if (history.length) {
    const fold = el("details", "reading-history"); fold.append(el("summary", null, "앞선 원문 읽기 " + history.length + "건"));
    history.forEach((context, index) => { const b = el("button", "reading-history-link", (context.generation + 1) + "세대 전 · " + (context.summary || T.sourcePhase[context.phase] || "저장된 재독")); b.dataset.sourceHistory = String(index); b.onclick = () => select(String(index), "source_history"); fold.append(b); });
    reading.append(fold);
  }
  if (sc) {
    const b = el("button", "reading-node"); b.dataset.source = "source_context";
    const current = sc.active_batch == null ? "" : " · " + (sc.active_batch + 1) + "/" + (sc.limits?.reading_batches || 1) + "차";
    b.append(el("span", "kicker", "원문으로 돌아가기" + current), el("b", null, T.sourcePhase[sc.phase] || sc.phase));
    const q = sc.pending_requests?.[0] || sc.requests?.[sc.batches?.[sc.active_batch]?.request_indices?.[0] ?? 0];
    b.append(el("span", "node-summary", sc.summary || q?.purpose || "저장된 문단과 읽기 응답을 확인합니다."));
    b.onclick = () => select("source_context", "source"); reading.append(b);
    if (sc.batches?.length) { const rail = el("div", "reading-rail"); for (const batch of sc.batches) { const n = el("span", "reading-batch " + (batch.phase === "COMPLETED" ? "done" : "current"), (batch.batch_index + 1) + "차 " + (batch.phase === "COMPLETED" ? "읽기 저장" : batch.phase === "SEARCHING" ? "검색" : "해석")); rail.append(n); } reading.append(rail); }
    if (S.steps.length) reading.append(el("div", "flow-arrow", "↓ 읽은 내용과 한계를 다음 가설에 전달"));
  }
  const threads = $("map-threads"); threads.replaceChildren();
  const addThread = (label, message, kind, open, related = true) => { if (threads.children.length >= 4) return; const b = el("button", "thread-node " + kind); b.classList.toggle("dim", !related); b.append(el("span", "map-tag " + kind, label), el("p", null, message), el("span", "thread-open", "맥락 열기 ↗")); b.onclick = open; threads.append(b); };
  for (const request of (sc?.pending_requests || []).slice(0, 2)) addThread("아직 실행하지 않은 읽기", request.purpose, "pending", () => select("source_context", "source"));
  const reviews = S.steps.filter(s => s.generation === S.mapGeneration && s.phase === "cross" && s.content);
  for (const review of reviews) {
    const objection = review.content.objections?.[0];
    if (objection) addThread(short(review.model_id) + "의 이의", objection.objection, "issue", () => select(review.id, "step"), mapRelatedStep(review));
  }
  for (const review of reviews) {
    const insight = review.content.insights?.[0];
    if (insight) addThread(T.insight[insight.status] || "모델이 제안한 연결", insight.connection, "connection", () => select(review.id, "step"), mapRelatedStep(review));
    const request = review.content.source_context_requests?.[0];
    if (request) addThread("검토자가 제안한 다음 읽기", request.purpose, "pending", () => select(review.id, "step"), mapRelatedStep(review));
  }
  if (!threads.children.length) {
    const gap = sc?.unresolved?.[0];
    if (gap) addThread("읽기 후에도 남은 질문", gap, "pending", () => select("source_context", "source"));
    else threads.append(el("p", "map-empty", "검토가 저장되면 이의, 새 연결, 후속 읽기 요청이 이곳에 나타납니다."));
  }
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(drawMapLinks);
}

function decisionLabel(entry) {
  const attempt = entry.attempts?.at(-1);
  if (entry.failure_detail || attempt?.status === "FAILED") return "선택 오류 · 재개 가능";
  if (entry.phase === "PLANNING" && ["STALLED", "UNKNOWN"].includes(attempt?.status)) return T.status[attempt.status];
  return T.decisionPhase[entry.phase] || entry.phase;
}
function renderDecisions(body) {
  const entries = S.doc.research_decisions || []; if (!entries.length) return;
  const node = (entry) => {
    const b = el("button", "decision-node" + (entry.failure_detail ? " failed" : "")); b.dataset.decision = String(entry.generation);
    b.append(el("span", "kicker", (entry.generation + 1) + "세대 전 · " + decisionLabel(entry)),
      el("b", null, T.action[entry.decision?.action] || "다음 행동을 선택하고 있습니다"),
      el("span", "node-summary", entry.decision?.reason || "저장된 후보, 현재 근거와 남은 비판을 함께 검토합니다."));
    b.onclick = () => select(String(entry.generation), "decision"); return b;
  };
  body.append(node(entries.at(-1)));
  if (entries.length > 1) { const fold = el("details", "reading-history"); fold.append(el("summary", null, "앞선 선택 " + (entries.length - 1) + "건")); for (const entry of entries.slice(0, -1)) fold.append(node(entry)); body.append(fold); }
}
function decisionDetail(body, kick, keep) {
  const entry = (S.doc.research_decisions || []).find(row => String(row.generation) === S.sel); if (!entry) return;
  kick.textContent = (entry.generation + 1) + "세대 전 · 다음 행동";
  const decision = entry.decision;
  body.append(el("h2", null, T.action[decision?.action] || "다음 행동 선택"), el("p", "muted", decisionLabel(entry)),
    el("p", "muted", "연구를 어디로 이어갈지에 대한 선택입니다. 가설의 과학적 지지 판정은 아닙니다."));
  if (decision) {
    body.append(el("h3", null, "선택 이유"), el("p", null, decision.reason));
    const parentId = decision.parent_candidate_id, parent = S.doc.population?.[parentId];
    if (parentId) {
      body.append(el("h3", null, "이어가는 부모 가설"), el("p", "source-path", parentId));
      if (parent) {
        const b = el("button", "step-link", (parent.generation + 1) + "세대 · " + short(S.doc.models[parent.lane]) + " 부모 가설 열기");
        const origin = parent.source_run_id ? S.runs.find(r => r.run_id === parent.source_run_id) : null;
        b.disabled = !!parent.source_run_id && !origin;
        b.onclick = async () => { if (origin) await selectRun(origin.name); const step = stepAt(parent.generation, "proposal", parent.lane); if (step) { S.mapGeneration = parent.generation; select(step.id, "step"); } };
        body.append(b);
        if (b.disabled) body.append(el("p", "muted", "부모는 현재 목록 밖의 저장된 연구에 있습니다: " + parent.source_run_id));
      }
    }
    list(body, "남은 질문", decision.unresolved);
    if (decision.source_context_requests?.length) { body.append(el("h3", null, "선택한 원문 질문")); for (const request of decision.source_context_requests) body.append(sourceRequestCard(request)); }
    if (entry.reading_index != null) {
      const archived = (S.doc.source_context_history || []).length > entry.reading_index;
      const b = el("button", "step-link", "이 선택에서 실행한 원문 읽기 열기");
      b.onclick = () => select(archived ? String(entry.reading_index) : "source_context", archived ? "source_history" : "source"); body.append(b);
    }
  }
  if (entry.failure_detail) body.append(el("p", "fail-box", entry.failure_detail));
  for (const attempt of entry.attempts || []) {
    const state = { SUCCEEDED: "응답 저장", RUNNING: "응답 대기", FAILED: "실행 오류", STALLED: "프로세스 종료", UNKNOWN: "상태 미확인", INTERRUPTED: "중단된 시도" }[attempt.status] || attempt.status;
    body.append(el("p", "muted", [attempt.model_id, state, fmtTime(attempt.started_at), dur(attempt.started_at, attempt.completed_at)].filter(Boolean).join(" · ")));
    if (attempt.failure_detail && attempt.failure_detail !== entry.failure_detail) body.append(el("p", "fail-box", attempt.failure_detail));
  }
  setInstr((entry.generation + 1) + "세대 전의 다음 행동 선택, 부모 가설, 원문과 남은 질문을 확인하고 연구를 이어가줘.", keep);
}

function drawMapLinks() {
  const svg = $("map-wires"), layout = svg?.parentElement; if (!layout?.getBoundingClientRect) return;
  svg.replaceChildren(); const frame = layout.getBoundingClientRect();
  svg.setAttribute("viewBox", "0 0 " + frame.width + " " + frame.height);
  svg.setAttribute("width", frame.width); svg.setAttribute("height", frame.height);
  if (frame.width < 500) return;
  const papers = [...layout.querySelectorAll(".paper-node")], nodes = [...layout.querySelectorAll(".flow-node")];
  const groups = paperGroups();
  for (const paper of papers) {
    if (S.mapPaper ? paper.dataset.paper !== S.mapPaper : S.selType !== "step") continue;
    const group = groups.find(g => g.key === paper.dataset.paper); if (!group) continue;
    for (const node of nodes) {
      if (!S.mapPaper && node.dataset.id !== S.sel) continue;
      const step = S.steps.find(s => s.id === node.dataset.id);
      if (!step || !group.claims.some(c => cites(step, c.claim_id))) continue;
      const a = paper.getBoundingClientRect(), b = node.getBoundingClientRect();
      const x1 = a.right - frame.left, y1 = a.top + a.height / 2 - frame.top;
      const x2 = b.left + b.width / 2 - frame.left, y2 = b.top - frame.top;
      if (b.left - frame.left <= x1) continue;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      const gutter = x1 + 12, rail = y2 - 8;
      path.setAttribute("d", `M ${x1} ${y1} C ${gutter} ${y1}, ${gutter} ${y1}, ${gutter} ${rail} L ${x2} ${rail} L ${x2} ${y2}`);
      path.setAttribute("class", "citation-wire"); svg.append(path);
      const end = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      end.setAttribute("cx", x2); end.setAttribute("cy", y2); end.setAttribute("r", "3"); end.setAttribute("class", "citation-port"); svg.append(end);
    }
  }
}

function paperDetail(key, body, kick, keep) {
  const group = paperGroups().find(p => p.key === key); if (!group) return;
  kick.textContent = "논문과 연결된 근거";
  body.append(el("h2", null, group.title));
  if (group.doi) { const a = el("a", "source-link", "논문 원문 열기 ↗"); a.href = "https://doi.org/" + encodeURI(group.doi); a.target = "_blank"; a.rel = "noopener noreferrer"; body.append(a, el("p", "muted", "DOI: " + group.doi)); }
  for (const doc of group.documents) { body.append(el("p", "note", (doc.scope === "FULL_TEXT" ? "원문 텍스트를 확보했습니다. 그림 이미지와 별도 보충자료를 읽었다는 뜻은 아닙니다." : "기존 지정 파일을 검색했습니다.") + (doc.status === "UNAVAILABLE" ? " 추가 원문 확보 실패: " + doc.detail : ""))); }
  body.append(el("h3", null, "이 출처에서 읽은 내용"), evidenceRows(group.claims.map(c => c.claim_id), "원문 발췌"));
  const related = S.steps.filter(s => group.claims.some(c => cites(s, c.claim_id)));
  body.append(el("h3", null, "가설과 검토에서의 사용"));
  for (const step of related) { const b = el("button", "paper-step-link", (step.generation + 1) + "세대 · " + short(step.model_id) + " · " + T.phase[step.phase]); b.onclick = () => select(step.id, "step"); body.append(b); }
  if (!related.length) body.append(el("p", "muted", "이 분기의 단계에서 인용한 기록은 아직 없습니다."));
  for (const path of group.paths) body.append(el("p", "source-path", path));
  setInstr(group.title + "의 원문 발췌가 어느 가설과 반론에 쓰였는지 대조하고, 해석이 달라진 이유를 설명해줘.", keep);
}

function renderFlow() {
  const flow = $("flow"); flow.replaceChildren();
  const generations = generationsShown();
  const chosenGeneration = S.doc.research_decisions?.at(-1)?.generation;
  if (!generations.includes(S.mapGeneration)) S.mapGeneration = S.steps.find(s => ["RUNNING", "FAILED", "STALLED"].includes(s.status))?.generation ?? (generations.includes(chosenGeneration) ? chosenGeneration : generations.at(-1));
  const picker = $("map-generations"); picker.replaceChildren();
  for (const g of generations) { const b = el("button", "generation-tab" + (g === S.mapGeneration ? " active" : ""), (g + 1) + "세대"); b.setAttribute("aria-pressed", String(g === S.mapGeneration)); b.title = genLabel[genStatus(g)]; b.onclick = () => { S.mapGeneration = g; renderSteps(); }; picker.append(b); }
  for (const g of generations.filter(g => g === S.mapGeneration)) {
    const group = el("div", "flow-generation");
    group.append(el("h3", null, (g + 1) + "세대"), el("p", "muted", isSingle() ? "단일 제안 · 상호 검토 기록 없음" : g ? "부모 가설과 이전 검토를 받아 수정" : "공급된 논문에서 출발"));
    for (const phase of ["proposal", "cross"]) {
      if (!S.steps.some(s => s.generation === g && s.phase === phase)) continue;
      if (phase === "cross") group.append(el("div", "flow-arrow", "↓ 상대 가설을 논문으로 대조"));
      const pair = el("div", "flow-pair");
      for (const lane of ["codex", "claude"]) {
        const s = stepAt(g, phase, lane); if (!s) continue;
        const node = el("button", "flow-node"); node.dataset.id = s.id;
        node.classList.toggle("selected", S.selType === "step" && S.sel === s.id);
        node.classList.toggle("dim", !mapRelatedStep(s));
        node.disabled = s.status === "PLANNED";
        node.append(el("span", "model", short(s.model_id)), el("span", "node-role", T.phase[phase]));
        const summary = s.content ? (phase === "proposal" ? firstSentence(s.content.mechanism) : firstSentence(s.content.objections?.[0]?.objection || s.content.insights?.[0]?.connection || "문헌 대조와 조건을 검토했습니다.")) : (s.status === "PLANNED" ? "앞선 단계가 끝나면 진행합니다." : T.status[s.status]);
        node.append(el("span", "node-summary", summary));
        const status = el("span", "st"); status.append(el("i", "dot " + s.status), el("span", null, T.status[s.status])); node.append(status);
        node.onclick = () => select(s.id, "step"); pair.append(node);
      }
      group.append(pair);
    }
    flow.append(group);
  }
  if (!generations.length) flow.append(el("p", "map-empty", sourceDone(sourceContext()) ? "새 가설 단계는 실행하지 않았습니다." : "원문 읽기가 끝나면 다음 가설로 이어집니다."));
}
function renderFilter() {
  $("filter-bar").hidden = !S.filter;
  $("filter-text").textContent = S.filter ? S.filter + " 인용: " + S.steps.filter(s => cites(s, S.filter)).length + "/" + S.steps.length + " 단계" : "";
}

function renderSteps() {
  renderConclusions(); renderFlow(); renderResearchMap(); renderFilter();
  const body = $("steps-body"); body.replaceChildren(); const d = S.doc;
  const done = S.steps.filter(s => s.status === "DONE").length, failed = S.steps.filter(s => s.status === "FAILED").length, running = S.steps.filter(s => s.status === "RUNNING").length;
  if (d.status === "NO_NEW_EVIDENCE" && !S.steps.length) {
    $("steps-meta").textContent = "새 세대 실행 없음";
    const tr = el("tr"), td = el("td", "empty", "원문 재독에서 추가 근거 없이 종료했습니다. 재독 상세에 종료 이유와 미해결 사항이 남아 있습니다."); td.colSpan = 6; tr.append(td); body.append(tr); return;
  }
  $("steps-meta").textContent = done + "/" + S.steps.length + " 단계 저장" + (running ? ", 진행 " + running : "") + (failed ? ", 실패 " + failed : "");
  for (const g of generationsShown()) {
    const gs = genStatus(g); const sep = el("tr", "gen-sep"); const td = el("td"); td.colSpan = 6; const w = el("span", "gs"); w.append(el("i", "dot " + (gs === "PARTIAL" ? "DONE" : gs)), el("span", null, (g + 1) + "세대 · " + genLabel[gs] + (isSingle(d) ? " · 제안 노드만 실행" : g && gs !== "PLANNED" ? " · 이전 세대의 검토와 피드백을 부모로 받음" : ""))); td.append(w); sep.append(td); body.append(sep);
    for (const [phase, lane] of [["proposal", "codex"], ["proposal", "claude"], ["cross", "codex"], ["cross", "claude"]]) { const s = stepAt(g, phase, lane); if (s) body.append(stepRow(s)); }
  }
}
function stepRow(s) {
  const tr = el("tr", "row " + (s.status === "PLANNED" ? "planned" : "")); tr.dataset.id = s.id; tr.tabIndex = 0;
  if (S.sel === s.id) tr.classList.add("selected"); if (!mapRelatedStep(s)) tr.classList.add("dim");
  const tdGen = el("td", "c-gen", "G" + (s.generation + 1));
  const tdRole = el("td", "c-role"); const role = el("span", "role"); if (s.phase === "proposal") role.append(el("span", null, s.generation ? "수정 가설" : "초기 가설")); else { role.append(el("span", null, "검토"), el("span", "arrow", "→"), el("span", "muted", short(S.doc.models[other(s.lane)]))); tdRole.title = short(s.model_id) + " 이 " + short(S.doc.models[other(s.lane)]) + " 가설을 논문으로 대조"; } tdRole.append(role);
  const tdModel = el("td", "c-model"); const m = el("span", "model"); m.append(el("i", s.lane), el("span", null, short(s.model_id))); tdModel.append(m);
  const tdStatus = el("td", "c-status"); const st = el("span", "st"); st.append(el("i", "dot " + s.status), el("span", null, T.status[s.status] + (s.attempts?.length > 1 ? " (" + s.attempts.length + "회)" : ""))); tdStatus.append(st);
  const tdSum = el("td", "c-summary"); tdSum.append(summaryOf(s));
  const tdTime = el("td", "c-time", s.status === "RUNNING" ? elapsed(s.started_at) : s.status === "DONE" && s.updated_at ? dur(s.started_at, s.updated_at) : s.updated_at ? fmtTime(s.updated_at) : "");
  tr.append(tdGen, tdRole, tdModel, tdStatus, tdSum, tdTime);
  if (s.status !== "PLANNED") { tr.onclick = () => select(s.id, "step"); tr.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(s.id, "step"); } }; }
  return tr;
}
function summaryOf(s) {
  const box = el("div", "summary"); const c = s.content;
  if (c && s.phase === "proposal") { box.append(el("span", "tok " + c.verdict_candidate, c.verdict_candidate), document.createTextNode(" " + firstSentence(c.mechanism))); return box; }
  if (c) { const t = c.literature_tests || []; if (t.length) { box.append(el("span", "muted", "문헌 대조 범위: ")); for (const k of ["CONTRADICTED", "CONSISTENT", "NOT_TESTED"]) { const n = t.filter(x => x.outcome === k).length; if (n) box.append(el("span", "tok " + k, T.outcome[k] + " " + n), document.createTextNode(" ")); } if ((c.insights || []).length) box.append(el("span", "tok", "통찰 " + c.insights.length), document.createTextNode(" ")); const lead = t.find(x => x.outcome === "CONTRADICTED") || t[0]; box.append(document.createTextNode(lead ? firstSentence(lead.reasoning) : "")); } else { box.append(el("span", "tok", "이의 " + (c.objections || []).length), document.createTextNode(" " + firstSentence(c.objections?.[0]?.objection || ""))); } return box; }
  if (s.status === "FAILED") { const last = s.attempts.at(-1); box.append(el("span", "fail", T.failure[last?.failure_class] || "모델 호출 실패"), document.createTextNode(" "), el("span", "muted", last?.failure_class || "")); return box; }
  if (s.status === "RUNNING") { box.append(document.createTextNode("모델 응답을 기다리고 있습니다.")); return box; }
  if (s.status === "STALLED") { box.append(document.createTextNode("응답 대기 중 프로세스가 종료되었습니다.")); return box; }
  if (s.status === "UNKNOWN") { box.append(document.createTextNode("실행 기록은 있으나 현재 프로세스 상태는 확인되지 않았습니다.")); return box; }
  box.append(document.createTextNode(s.phase === "proposal" ? (s.generation ? "이전 세대의 피드백을 받은 뒤 시작" : "논문 근거를 받은 뒤 시작") : "상대 가설이 저장된 뒤 시작")); return box;
}

/* ---------- claims table ---------- */
function renderClaims() {
  if (!S.doc) return;
  const body = $("claims-body"); body.replaceChildren(); const q = $("claim-search").value.trim().toLowerCase(); const counts = citationCounts();
  $("claims-meta").textContent = "근거 " + S.doc.claims.length + "건 · 출처 파일 " + new Set(S.doc.claims.map(c => c.paper_id)).size + "개";
  $("searched-scope").textContent = S.doc.searched_scope || "검색 범위가 기록되지 않았습니다.";
  for (const c of S.doc.claims) {
    const hay = (c.claim_id + " " + c.paper_id + " " + c.statement + " " + (c.verbatim_quote || "")).toLowerCase(); if (q && !hay.includes(q)) continue;
    const tr = el("tr", "row"); tr.dataset.claim = c.claim_id; tr.tabIndex = 0;
    if (S.sel === c.claim_id && S.selType === "claim") tr.classList.add("selected"); if (S.filter && S.filter !== c.claim_id) tr.classList.add("dim");
    const tdId = el("td", "c-id"); const ch = el("button", "chip" + (S.filter === c.claim_id ? " on" : ""), c.claim_id); ch.setAttribute("aria-pressed", String(S.filter === c.claim_id)); ch.onclick = (e) => { e.stopPropagation(); toggleFilter(c.claim_id); }; tdId.append(ch);
    tr.append(tdId, (() => { const t = el("td", "c-stmt"); t.append(el("div", "stmt", c.statement)); return t; })(), el("td", "c-layer", (c.evidence_layer || c.claim_type || "").replace(/_/g, " ")), (() => { const t = el("td", "c-paper"); t.append(el("div", "paper", (c.paper_id || "").replace(/^docs\/papers\//, "").replace(/\/text\.md$/, ""))); t.title = c.paper_id; return t; })(), el("td", "c-cites", String(counts.get(c.claim_id) || 0)));
    tr.onclick = () => select(c.claim_id, "claim"); tr.onkeydown = (e) => { if (e.target === tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(c.claim_id, "claim"); } };
    body.append(tr);
  }
  if (!body.children.length) { const tr = el("tr"), td = el("td", "empty", "검색 결과가 없습니다. 다른 근거 ID나 문구를 입력하세요."); td.colSpan = 5; tr.append(td); body.append(tr); }
}
function toggleFilter(id) { if (S.filter === id) { S.filter = null; renderSteps(); renderClaims(); if (S.sel) renderDetail(true); } else select(id, "claim"); }

/* ---------- selection + detail ---------- */
function select(id, type, push = true) { if (!S.sel) S.returnFocus = {id, type}; if (push && S.sel && (S.sel !== id || S.selType !== type)) S.hist.push([S.sel, S.selType]); S.sel = id; S.selType = type; if (type === "claim") S.filter = id; $("app").classList.add("open"); renderSteps(); renderClaims(); renderDetail(false); $("detail-body").scrollTop = 0; syncPanelAccess(); $("detail-close").focus(); }
function closeDetail() { S.sel = null; S.selType = null; S.hist = []; $("app").classList.remove("open"); syncPanelAccess(); if (S.doc) { renderFlow(); renderResearchMap(); } for (const tr of document.querySelectorAll("tr.row,.flow-node,.paper-node")) { tr.classList.remove("selected"); if (S.returnFocus && (S.returnFocus.type === "step" ? tr.dataset.id : S.returnFocus.type === "paper" ? tr.dataset.paper : tr.dataset.claim) === S.returnFocus.id) tr.focus(); } if (S.returnFocus?.type === "source") (document.querySelector(".reading-node") || $("source-open"))?.focus(); S.returnFocus = null; }
const overlayPanel = matchMedia("(max-width:1360px)");
function syncPanelAccess() { const modal = !!S.sel && overlayPanel.matches; for (const node of document.querySelectorAll(".main,.side")) node.inert = modal; $("detail").setAttribute("role", modal ? "dialog" : "complementary"); $("detail").setAttribute("aria-modal", String(modal)); }
overlayPanel.addEventListener("change", syncPanelAccess);
function chip(id) { const c = el("button", "chip" + (S.filter === id ? " on" : ""), id); c.title = claimById(id)?.statement || id; c.onclick = (e) => { e.stopPropagation(); select(id, "claim"); }; return c; }
function chipsRow(ids) { const row = el("div", "chips"); for (const id of ids || []) row.append(chip(id)); if (!(ids || []).length) row.append(el("span", "muted", "인용 근거 없음")); return row; }
/* Evidence rows: claim -> relation -> quote; selected row expands the passage inline. */
function evidenceRows(ids, relation) {
  const wrap = el("div", "ev");
  if (!(ids || []).length) { wrap.append(el("span", "muted", "인용 근거 없음")); return wrap; }
  for (const id of ids) {
    const c = claimById(id); const row = el("details", "ev-row"); const sum = el("summary");
    row.dataset.expandKey = JSON.stringify(["evidence", relation, id]);
    sum.append(el("span", "chip", id), el("span", "ev-rel", relation || ""), el("span", "ev-stmt", c ? c.statement : "(근거 카드 없음)"));
    row.append(sum);
    if (c) { const q = el("blockquote", null, c.verbatim_quote || "(저장된 발췌 없음)"); const meta = el("div", "ev-meta"); meta.append(el("span", null, (c.paper_id || "").replace(/^docs\/papers\//, "").replace(/\/text\.md$/, ""))); if (c.source_locator) meta.append(el("span", null, c.source_locator.char_start + "-" + c.source_locator.char_end + " 문자")); meta.append(el("span", null, (c.evidence_layer || "").replace(/_/g, " "))); const open = el("button", "step-link", "근거 상세"); open.onclick = (e) => { e.preventDefault(); select(id, "claim"); }; meta.append(open); row.append(q, meta); }
    wrap.append(row);
  }
  return wrap;
}
function list(body, title, items, ordered) { if (!items?.length) return; body.append(el("h3", null, title)); const ul = el(ordered ? "ol" : "ul"); for (const x of items) ul.append(el("li", null, x)); body.append(ul); }
function setInstr(text, keep) { if (!keep) $("instruction").value = text; }
function expansionNodes(body) {
  const counts = new Map();
  return [...body.querySelectorAll("details")].map(d => {
    const key = d.dataset.expandKey || d.querySelector("summary")?.textContent || "details";
    const occurrence = counts.get(key) || 0; counts.set(key, occurrence + 1);
    return [key + ":" + occurrence, d];
  });
}

function renderDetail(keep) {
  const body = $("detail-body"), kick = $("detail-kicker"); const scrollTop = body.scrollTop;
  const expanded = new Map(keep ? expansionNodes(body).map(([key, d]) => [key, d.open]) : []);
  body.replaceChildren(); $("detail-back").hidden = !S.hist.length;
  if (!S.sel) { body.append(el("div", "detail-empty", "단계 행이나 근거 행을 선택하면 내용이 여기에 표시됩니다.")); return; }
  if (S.selType === "claim") { claimDetail(S.sel, body, kick, keep); if (keep) body.scrollTop = scrollTop; return; }
  if (S.selType === "paper") { paperDetail(S.sel, body, kick, keep); if (keep) { for (const [key, d] of expansionNodes(body)) if (expanded.has(key)) d.open = expanded.get(key); body.scrollTop = scrollTop; } return; }
  if (S.selType === "decision") {
    decisionDetail(body, kick, keep);
    if (keep) body.scrollTop = scrollTop;
    return;
  }
  if (S.selType === "source" || S.selType === "source_history") {
    sourceDetail(body, kick, keep, S.selType === "source_history" ? S.doc.source_context_history?.[Number(S.sel)] : sourceContext());
    if (keep) { for (const [key, d] of expansionNodes(body)) if (expanded.has(key)) d.open = expanded.get(key); body.scrollTop = scrollTop; }
    return;
  }
  const s = S.steps.find(x => x.id === S.sel); if (!s) return;
  kick.textContent = (s.generation + 1) + "세대 · " + T.phase[s.phase] + " · " + s.model_id;
  body.append(el("h2", null, s.phase === "proposal" ? (s.content ? firstSentence(s.content.mechanism) : (s.generation ? "수정 가설" : "초기 가설")) : short(s.model_id) + " 이 " + short(S.doc.models[other(s.lane)]) + " 가설을 논문으로 대조"));
  const bd = el("div", "badges"); const st = el("span", "badge " + s.status); st.append(el("i", "dot " + s.status), el("span", null, T.status[s.status])); bd.append(st);
  if (s.started_at) bd.append(el("span", "badge", "시작 " + fmtTime(s.started_at))); if (s.updated_at && s.status !== "RUNNING" && s.started_at) bd.append(el("span", "badge", "소요 " + dur(s.started_at, s.updated_at))); if (s.status === "RUNNING") bd.append(el("span", "badge RUNNING", elapsed(s.started_at) + " 경과")); body.append(bd);
  for (const a of s.attempts || []) if (a.status === "FAILED") { const f = el("div", "fail-box"); f.append(el("b", null, "시도 " + a.attempt_index + " 실패: "), document.createTextNode(T.failure[a.failure_class] || ""), el("code", null, a.failure_class || "")); if (a.failure_detail) f.append(el("p", null, a.failure_detail)); body.append(f); }
  if (s.status === "FAILED") body.append(el("p", "note", isSingle() ? "실행 오류는 문헌 근거 부족과 다릅니다. 저장된 요청과 오류를 확인한 뒤 후속 실행을 지시하세요." : "실행 오류는 문헌 근거 부족과 다릅니다. 같은 입력으로 재개하면 이 단계만 다시 호출되고 성공한 응답은 유지됩니다."));
  if (s.content) { if (s.phase === "proposal") briefDetail(s, body); else crossDetail(s, body); }
  setInstr(s.status === "FAILED" ? (s.generation + 1) + "세대 " + s.model_id + " " + T.phase[s.phase] + " 호출이 실패했어. 원인을 확인하고 같은 입력으로 재개해줘." : s.phase === "proposal" ? (s.generation + 1) + "세대 " + s.model_id + " 가설의 예측 중 논문 근거로 검증 가능한 것과 미관측인 것을 구분해줘." : (s.generation + 1) + "세대 " + s.model_id + " 의 문헌 대조에서 불일치 판정의 조건 비교 가능성을 다시 확인해줘.", keep);
  if (keep) { for (const [key, d] of expansionNodes(body)) if (expanded.has(key)) d.open = expanded.get(key); body.scrollTop = scrollTop; }
}
function briefDetail(s, body) {
  const b = s.content; const bd = el("div", "badges"); bd.append(el("span", "tok " + b.verdict_candidate, b.verdict_candidate), el("span", "muted", "모델 자기평가 " + b.confidence + " (입증 확률 아님)")); body.append(bd);
  body.append(el("h3", null, "이번 설명"), el("p", null, b.mechanism));
  const parentIds = candidateFor(s)?.[1]?.parent_ids || [];
  if (parentIds.length) {
    const before = el("section", "parent-explanation"); before.append(el("h3", null, "이어받은 이전 설명"));
    for (const id of parentIds) { const parent = stepForCandidate(id); if (parent?.content) before.append(el("p", null, explanationExcerpt(parent.content.mechanism))); before.append(ancestorButton(id, S.doc.population?.[id])); }
    body.append(before);
  }
  const peer = stepAt(s.generation, "cross", other(s.lane));
  const review = el("section", "peer-review"); review.append(el("h3", null, "이 가설에 대한 상대 검토"));
  if (peer?.content) {
    const c = peer.content, objections = c.objections || [], unresolved = c.unresolved_contradictions || [];
    const link = el("button", "step-link", short(peer.model_id) + "의 검토 열기 · 이의 " + objections.length + "건 · 미해결 모순 " + unresolved.length + "건");
    link.onclick = () => select(peer.id, "step"); review.append(link);
    review.append(el("p", "muted", "검토도 모델의 해석입니다. 원문과 현재 가설의 조건을 함께 확인하세요."));
    const last = isFinalGeneration(s.generation);
    if (last) review.append(el("p", "muted", "이 최종 가설은 아래 검토 이후 다시 수정되지 않았습니다."));
    const fold = el("details", "fold"); fold.open = last; fold.dataset.expandKey = last ? "peer-review-final" : "peer-review";
    fold.append(el("summary", null, "검토에서 제기한 쟁점"));
    const ol = el("ol");
    for (const o of objections) { const li = el("li"); li.append(el("b", null, firstSentence(o.target_assertion)), el("p", null, firstSentence(o.objection))); ol.append(li); }
    if (objections.length) fold.append(ol);
    list(fold, "미해결 모순", unresolved);
    if (!objections.length && !unresolved.length) fold.append(el("p", "muted", "저장된 검토에 이의와 미해결 모순이 없습니다. 가설의 입증을 뜻하지는 않습니다."));
    review.append(fold);
  } else {
    review.append(el("p", "muted", "상대 검토: " + (peer ? T.status[peer.status] || peer.status : "기록 없음") + ". 아직 검토 내용이 저장되지 않았습니다."));
    if (peer && peer.status !== "PLANNED") { const link = el("button", "step-link", "검토 단계 상태 보기"); link.onclick = () => select(peer.id, "step"); review.append(link); }
  }
  body.append(review);
  body.append(el("h3", null, "적용 범위"), el("p", null, b.scope));
  list(body, "검토할 예측", b.predictions, true); list(body, "경쟁 설명", b.alternatives, true); list(body, "반증 조건", b.falsifiers); list(body, "필요한 측정", b.measurements);
  body.append(el("h3", null, "가상 실험 설계"), el("p", null, b.validation_plan?.design || "")); body.append(el("h3", null, "가장 강한 반론"), el("p", null, b.strongest_counterargument));
  list(body, "판정을 바꾸는 조건", b.conditions_that_change_verdict); list(body, "아직 없는 근거", b.missing_evidence); list(body, "불확실성", b.uncertainties);
  body.append(el("h3", null, "인용 근거 " + (b.evidence_links || []).length + "건"), evidenceRows(b.evidence_links, "가설이 인용"));
}
function crossDetail(s, body) {
  const c = s.content; body.append(el("p", "muted", "판정은 모델의 해석이며 새 관측이 아닙니다. 각 판정은 카드에 적힌 대조 범위에만 적용되며, 연결된 원래 예측 전체를 판정한 것이 아닙니다. P#는 상대 가설 카드의 예측 순서입니다."));
  const target = stepAt(s.generation, "proposal", other(s.lane));
  if (target?.content) { const link = el("button", "step-link", "검토 대상: " + short(target.model_id) + " 가설 열기"); link.onclick = () => select(target.id, "step"); body.append(link); }
  const tests = c.literature_tests || [];
  if (tests.length) { body.append(el("h3", null, "문헌 대조 " + tests.length + "건")); for (const t of tests) {
    const card = el("div", "test"); const th = el("div", "th"); th.append(el("span", "tok " + t.outcome, T.outcomeLong[t.outcome]), el("span", "tok", T.comparability[t.comparability]), el("span", "tok " + t.discriminates, T.discriminates[t.discriminates])); card.append(th);
    card.append(el("h4", null, "이 판정이 적용되는 대조 범위"), el("p", "scope", t.test_scope));
    const vs = el("div", "vs"); const f = el("div"); f.append(el("span", "lbl", "가설의 기대 · " + T.outcome[t.outcome]), document.createTextNode(t.focal_expectation)); const r = el("div"); r.append(el("span", "lbl", (t.alternative_origin === "REVIEWER_PROPOSED" ? "검토자 제안 대안" : "경쟁 설명 " + ((t.alternative_index ?? 0) + 1)) + " · " + T.outcome[t.competing_outcome]), document.createTextNode(t.competing_expectation)); vs.append(f, r); card.append(vs);
    card.append(el("h4", null, "연결된 원래 예측 P" + (t.prediction_index + 1) + " · 전체 판정 아님"), el("p", "target-prediction", t.target_prediction || ""), el("h4", null, "모델의 판단"), el("p", null, t.reasoning), el("p", "lim", "한계: " + t.limitation), el("h4", null, "대조에 쓴 원문"), evidenceRows(t.evidence_links, T.outcome[t.outcome])); body.append(card); } }
  for (const i of c.insights || []) { const card = el("div", "test insight"); const th = el("div", "th"); th.append(el("span", "tok", T.insight[i.status] || i.status)); card.append(th, el("p", null, i.connection), el("p", null, i.what_changes), el("p", "lim", "한계: " + i.limitation), evidenceRows(i.evidence_links, "연결 근거")); body.append(card); }
  const d = el("details", "fold"); const finalReview = isFinalGeneration(s.generation); d.dataset.expandKey = finalReview ? "cross-issues-final" : "cross-issues"; if (!tests.length || finalReview) d.open = true; d.append(el("summary", null, "이의 " + (c.objections || []).length + "건, 미해결 모순 " + (c.unresolved_contradictions || []).length + "건"));
  for (const o of c.objections || []) { const card = el("div", "test"); card.append(el("p", null, "대상: " + o.target_assertion), el("p", null, o.objection), el("p", "lim", "대안 설명: " + o.alternative_explanation), evidenceRows(o.evidence_links, "이의 근거")); d.append(card); }
  if ((c.unresolved_contradictions || []).length) { const ul = el("ul"); for (const u of c.unresolved_contradictions) ul.append(el("li", null, u)); d.append(ul); }
  body.append(d);
  if (!tests.length) body.append(el("p", "note", "이 실행은 구조화된 문헌 대조 항목이 없는 방식입니다 (기존 방식 비교군)."));
  if (c.source_context_requests?.length) {
    body.append(el("h3", null, "원문 재독 요청"), el("p", "muted", "검토자가 제안한 읽기 요청입니다. 이 기록만으로 원문 조회가 실행된 것은 아닙니다."));
    for (const r of c.source_context_requests) body.append(sourceRequestCard(r));
  }
}
function sourceRequestCard(r) {
  const card = el("section", "test source-request");
  card.append(chipsRow([r.claim_id]), el("h4", null, "검색 질의"), el("p", "source-query", r.query), el("h4", null, "읽으려는 이유"), el("p", null, r.purpose));
  return card;
}
function sourceDetail(body, kick, keep, sc = sourceContext()) {
  if (!sc) return;
  kick.textContent = (sc.generation == null ? "" : (sc.generation + 1) + "세대 전 · ") + "원문 재독";
  body.append(el("h2", null, T.sourcePhase[sc.phase] || sc.phase), el("p", "muted", "요청한 근거의 문서에서 관련 문단을 읽습니다. DOI로 확보한 원문과 기존 지정 파일의 검색 범위를 구분하며, 같은 논문의 추가 발췌는 독립 반복이 아닙니다."));
  if (sc.stop_reason) body.append(el("p", "note", T.stopReason[sc.stop_reason] || sc.stop_reason));
  if (sc.summary) body.append(el("h3", null, "재독 결과"), el("p", null, sc.summary));
  if (sc.failure_class || sc.failure_detail) { const box = el("div", "fail-box"); box.append(el("b", null, "재독 오류"), el("code", null, sc.failure_class || ""), el("p", null, sc.failure_detail || "")); body.append(box); }
  if (sc.batches?.length) {
    body.append(el("h3", null, "읽기 흐름 · " + sc.batches.length + "/" + sc.limits.reading_batches + "차"));
    for (const batch of sc.batches) { const fold = el("details", "fold"); fold.dataset.expandKey = "reading-batch-" + batch.batch_index; fold.append(el("summary", null, (batch.batch_index + 1) + "차 · " + (batch.phase === "COMPLETED" ? "읽기 저장" : T.sourcePhase[batch.phase] || batch.phase))); if (batch.summary) fold.append(el("p", null, batch.summary)); list(fold, "남은 질문", batch.unresolved); body.append(fold); }
  }
  if (sc.documents?.length) { body.append(el("h3", null, "문서 확보 상태")); for (const doc of sc.documents) {
    const box = el("div", "source-document"); box.append(el("b", null, doc.title || paperOf(doc.path)), el("span", "map-tag " + (doc.scope === "FULL_TEXT" ? "fresh" : ""), doc.scope === "FULL_TEXT" ? "원문 텍스트" : "기존 지정 파일"), el("p", "source-path", doc.path));
    if (doc.doi) { const a = el("a", "source-link", "DOI 원문 ↗"); a.href = "https://doi.org/" + encodeURI(doc.doi); a.target = "_blank"; a.rel = "noopener noreferrer"; box.append(a); }
    if (doc.scope === "FULL_TEXT") box.append(el("p", "muted", "검색 가능한 텍스트와 캡션입니다. 그림 이미지와 별도 보충자료는 포함하지 않습니다."));
    if (doc.detail) box.append(el("p", doc.status === "UNAVAILABLE" ? "note" : "muted", doc.detail)); body.append(box);
  } }
  body.append(el("h3", null, "요청과 원문"));
  if (!sourceRequests(sc).length) body.append(el("p", "muted", "저장된 재독 요청이 없습니다."));
  sourceRequests(sc).forEach((r, index) => {
    const card = sourceRequestCard(r), found = searchResultFor(sc, index);
    if (found?.batch_index != null) card.append(el("span", "map-tag", (found.batch_index + 1) + "차 검색"));
    if (!found) card.append(el("p", "muted", sourceDone(sc) ? "이 요청의 검색 결과가 저장되지 않았습니다." : "이 요청의 검색 결과는 아직 저장되지 않았습니다."));
    else {
      card.append(el("p", "muted", (found.search_method === "ranked_terms" ? "용어 검색 후보 " : "문구 일치 ") + found.total_matches + " · 이미 읽은 구간 " + found.existing_matches + " · 앞선 요청과 중복 " + found.duplicate_matches + " · 검색 개수 제한으로 제외 " + found.omitted_matches + " · 분량 제한으로 제외 " + found.omitted_by_budget));
      if (found.search_method === "ranked_terms") card.append(el("p", "muted", "검색어: " + (found.query_terms || []).join(" · ") + ". 검색 순위는 과학적 지지 강도가 아닙니다."));
      if (!found.total_matches) card.append(el("p", "note", "지정 문서에서 이 문구를 찾지 못했습니다. 표현이 다르거나 해당 내용이 이 파일에 없을 수 있습니다."));
      for (const match of matchesFor(sc, found)) {
        const fold = el("details", "fold source-match"); fold.dataset.expandKey = JSON.stringify(["source", match.path, match.char_start, match.char_end]);
        fold.append(el("summary", null, paperOf(match.path) + " · " + match.char_start + "–" + match.char_end + " 문자"), el("blockquote", null, match.quote)); card.append(fold);
      }
    }
    body.append(card);
  });
  body.append(el("h3", null, "문단 해석"));
  if (!sc.attempts?.length) body.append(el("p", "muted", "저장된 모델 읽기 시도가 없습니다."));
  for (const attempt of sc.attempts || []) {
    const row = el("div", attempt.status === "FAILED" ? "fail-box" : "source-attempt");
    row.append(el("b", null, (attempt.batch_index == null ? "" : (attempt.batch_index + 1) + "차 · ") + "시도 " + attempt.attempt_index + " · " + (T.sourceAttempt[attempt.status] || attempt.status)), el("p", "muted", [attempt.model_id, fmtTime(attempt.started_at), dur(attempt.started_at, attempt.completed_at)].filter(Boolean).join(" · ")));
    if (attempt.failure_class) row.append(el("code", null, attempt.failure_class));
    if (attempt.failure_detail) row.append(el("p", null, attempt.failure_detail)); body.append(row);
  }
  if (sc.added_claim_ids?.length) body.append(el("h3", null, "추가한 근거"), evidenceRows(sc.added_claim_ids, "같은 논문의 발췌 보완"));
  list(body, "아직 해결되지 않은 사항", sc.unresolved);
  if (sc.pending_requests?.length) { body.append(el("h3", null, "실행하지 않은 후속 요청")); for (const request of sc.pending_requests) body.append(sourceRequestCard(request)); }
  setInstr("이 연구의 원문 재독 요청, 찾은 문단, 추가한 근거와 미해결 사항을 함께 확인하고 다음 연구 분기를 이어가줘.", keep);
}
function claimDetail(id, body, kick, keep) {
  const c = claimById(id); if (!c) return; kick.textContent = "원문 근거";
  body.append(el("h2", null, id), el("p", null, c.statement), el("h3", null, "원문 발췌"), el("blockquote", null, c.verbatim_quote || "(저장된 발췌 없음)"));
  const dl = el("dl", "kv"); const kv = (k, v) => { if (v == null || v === "") return; dl.append(el("dt", null, k), el("dd", null, String(v))); };
  kv("문서", c.paper_id); if (c.source_locator) kv("위치", c.source_locator.char_start + "–" + c.source_locator.char_end + " 문자"); kv("근거 층", c.evidence_layer); kv("주장 유형", c.claim_type); kv("저자 입장", c.author_stance); kv("방향", c.direction); for (const [k, v] of Object.entries(c.scope || {})) kv(k, v);
  const q = c.quantitative || {}; const qs = [q.magnitude_text, q.effect_size, q.p_value != null ? "p=" + q.p_value : null, q.sample_size != null ? "n=" + q.sample_size : null].filter(x => x != null && x !== "").join(", "); if (qs) kv("정량", qs);
  body.append(el("h3", null, "출처 정보"), dl);
  const uses = S.steps.filter(s => cites(s, id)); body.append(el("h3", null, "이 근거를 인용한 단계 " + uses.length)); const ul = el("ul"); for (const s of uses) { const li = el("li"); const b = el("button", "step-link", (s.generation + 1) + "세대 " + short(s.model_id) + " " + T.phase[s.phase]); b.onclick = () => { select(s.id, "step"); const tr = document.querySelector('tr.row[data-id="' + s.id + '"]'); if (tr) tr.scrollIntoView({ block: "center", behavior: "smooth" }); }; li.append(b); ul.append(li); } body.append(ul);
  const fb = el("button", null, S.filter === id ? "표에서 강조 해제" : "이 근거를 인용한 단계만 강조"); fb.onclick = () => toggleFilter(id); body.append(el("p", null, ""), fb);
  setInstr(id + " 발췌가 가설이 주장하는 연결을 실제로 지지하는지, 종·구획·시간 척도가 맞는지 원문으로 다시 확인해줘.", keep);
}

/* ---------- events ---------- */
$("detail-close").onclick = closeDetail;
$("detail-back").onclick = () => { const p = S.hist.pop(); if (p) select(p[0], p[1], false); };
$("claim-search").oninput = renderClaims;
$("run-select").onchange = (e) => selectRun(e.target.value);
$("filter-clear").onclick = () => toggleFilter(S.filter);
$("map-reset").onclick = () => { S.mapPaper = null; S.filter = null; closeDetail(); renderSteps(); renderClaims(); };
$("execution-details").ontoggle = () => { if ($("execution-details").open && S.doc) renderResearchMap(); };
if (typeof window !== "undefined") window.addEventListener("resize", () => requestAnimationFrame(drawMapLinks));
$("copy").onclick = async () => { const ctx = ["[Epistemic Foundry 연구 모니터]", "연구 파일: " + S.name, "질문: " + (S.doc?.question || ""), "선택: " + (S.selType === "claim" ? "근거 " + S.sel : S.sel || "없음"), "", $("instruction").value].join("\n"); try { await navigator.clipboard.writeText(ctx); $("copy-status").textContent = "복사됨. Codex 대화에 붙여넣어 지시하세요."; } catch { $("instruction").value = ctx; $("instruction").select(); $("copy-status").textContent = "클립보드 접근 불가. 텍스트를 직접 복사하세요."; } };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.sel) { e.preventDefault(); closeDetail(); } if (e.key === "Tab" && S.sel && overlayPanel.matches) { const nodes = [...$("detail").querySelectorAll("button:not(:disabled),textarea,summary,a[href]")].filter(n => n.getClientRects().length); const first = nodes[0], last = nodes.at(-1); if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); } } });
setInterval(() => { if (!S.doc || !S.connected) return; for (const s of S.steps) if (s.status === "RUNNING") { const td = document.querySelector('tr.row[data-id="' + s.id + '"] td.c-time'); if (td) td.textContent = elapsed(s.started_at); } }, 1000);
poll(); setInterval(poll, 2000);
