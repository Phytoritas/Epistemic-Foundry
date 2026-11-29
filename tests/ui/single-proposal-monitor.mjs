import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

// Run the actual renderer against a minimal DOM; no server or model call.
function element(tag = '') {
  return {tag, children: [], dataset: {}, value: '', textContent: '', hidden: false,
    className: '', classList: {add() {}, remove() {}, toggle() {}},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute() {}, focus() {},
    querySelectorAll(selector) { return this.children.flatMap(n => [n, ...(n.querySelectorAll?.('*') || [])]).filter(n => selector === '*' || n.tag === selector); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }};
}
const elements = new Map();
const document = {
  createElement: element, createTextNode: text => ({textContent: text}),
  getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
  querySelectorAll() { return []; }, querySelector() { return null; }, addEventListener() {},
};
const sandbox = {document, setInterval() {}, matchMedia: () => ({matches: false, addEventListener() {}})};
vm.createContext(sandbox);
const source = readFileSync(new URL('../../plugins/epistemic-foundry/ui/app.js', import.meta.url), 'utf8')
  .replace('poll(); setInterval(poll, 2000);', '');
vm.runInContext(source, sandbox);
const text = node => (node.textContent || '') + (node.children || []).map(text).join(' ');
const descendants = node => [node, ...(node.children || []).flatMap(descendants)];
const nodeCount = () => descendants(elements.get('flow')).filter(n => n.className === 'flow-node').length;
const rows = () => elements.get('steps-body').children.filter(n => n.dataset?.id);
const question = 'What affects the drying of the test material?';

const proposal = {id: 'g3:proposal:codex', generation: 3, phase: 'proposal', lane: 'codex',
  model_id: 'gpt-exact', status: 'DONE', attempts: [], content: {
    mechanism: 'Airflow may affect drying within the chamber.', scope: 'Chamber observations',
    verdict_candidate: 'UNDERDETERMINED', confidence: 0.5, evidence_links: []}};
sandbox.fixture = {document_kind: 'single_proposal', name: 'proposal.json', case: 'proposal', arm: 'proposal',
  question, status: 'COMPLETED', process_state: 'UNKNOWN', models: {codex: 'gpt-exact'},
  generations: 0, completed_generations: 0, provider_calls: 1, claims: [], steps: [proposal]};
vm.runInContext('S.doc=fixture; S.steps=fixture.steps; S.runs=[fixture]; renderRuns(); renderHeader(); renderSteps(); briefDetail(S.steps[0], $("detail-body"));', sandbox);
assert.equal(nodeCount(), 1);
assert.equal(rows().length, 1);
assert.equal(rows()[0].dataset.id, proposal.id);
assert.match(text(elements.get('run-facts')), /상호 검토 기록 없음/);
assert.match(text(elements.get('run-facts')), /호출 시도/);
assert.ok(descendants(elements.get('run-facts')).some(n => n.title?.includes('실행 전 예약')));
assert.doesNotMatch(text(elements.get('run-facts')), /undefined|0 \/ 0/);
assert.doesNotMatch(text(elements.get('flow')), /상대 가설을 논문으로 대조/);
assert.match(text(elements.get('detail-body')), /기록 없음/);
assert.doesNotMatch(text(elements.get('run-list')), /0\/0/);

sandbox.fixture.status = 'RUNNING'; sandbox.fixture.steps[0].status = 'UNKNOWN'; sandbox.fixture.steps[0].content = null;
vm.runInContext('renderHeader(); renderSteps();', sandbox);
assert.match(text(elements.get('alert')), /확인할 수 없습니다/);
assert.match(text(elements.get('steps-body')), /상태 미확인/);
assert.doesNotMatch(text(elements.get('steps-body')), /모델 응답을 기다리고/);

// Existing two-lane councils keep all actual phase nodes, including planned ones.
sandbox.fixture = {name: 'full.json', arm: 'research', question, status: 'RUNNING',
  process_state: 'ALIVE', models: {codex: 'gpt-exact', claude: 'claude-exact'},
  generations: 1, completed_generations: 0, provider_calls: 1, claims: [],
  steps: ['proposal', 'cross'].flatMap(phase => ['codex', 'claude'].map(lane => ({
    id: `g0:${phase}:${lane}`, generation: 0, phase, lane, model_id: lane,
    status: 'PLANNED', content: null, attempts: [],
  })))};
vm.runInContext('S.doc=fixture; S.steps=fixture.steps; renderHeader(); renderSteps();', sandbox);
assert.equal(nodeCount(), 4);
assert.equal(rows().length, 4);
assert.match(text(elements.get('flow')), /상대 가설을 논문으로 대조/);
// A branch starts after its external parent; the last review remains visible.
sandbox.fixture.status = 'COMPLETED';
sandbox.fixture.completed_generations = 1;
sandbox.fixture.arm = 'continuation';
sandbox.fixture.continuation = {source_run_id: 'prior-run', evidence_changes: {added: ['E2'], changed: [], removed: []}};
sandbox.fixture.steps.forEach(s => {s.generation = 3; s.id = `g3:${s.phase}:${s.lane}`; s.status = 'DONE';});
vm.runInContext('S.doc=fixture; S.steps=fixture.steps; renderHeader(); renderSteps();', sandbox);
assert.equal(nodeCount(), 4);
assert.match(text(elements.get('flow')), /4세대/);
assert.doesNotMatch(text(elements.get('flow')), /1세대/);
assert.match(text(elements.get('run-facts')), /prior-run/);
assert.equal(vm.runInContext('isFinalGeneration(3)', sandbox), true);

// Branch context is readable without replacing or resetting it on every poll.
assert.equal(elements.get('branch-memo').hidden, true);
const memo = '시험 재료의 건조 조건을 원문에서 확인합니다.\n두 시료의 시작 질량을 비교합니다.\n<script>literal note</script>';
sandbox.fixture.continuation.reason = memo;
vm.runInContext('renderHeader();', sandbox);
assert.equal(elements.get('branch-memo').hidden, false);
assert.equal(elements.get('branch-memo-text').textContent, memo);
assert.equal(elements.get('branch-memo-text').children.length, 0);
elements.get('branch-memo').open = true;
elements.get('branch-memo-text').scrollTop = 43;
vm.runInContext('renderHeader();', sandbox);
assert.equal(elements.get('branch-memo').open, true);
assert.equal(elements.get('branch-memo-text').scrollTop, 43);
sandbox.fixture.name = 'different-branch.json';
vm.runInContext('renderHeader();', sandbox);
assert.equal(elements.get('branch-memo').open, false);
assert.equal(elements.get('branch-memo-text').scrollTop, 0);
delete sandbox.fixture.continuation;
vm.runInContext('renderHeader();', sandbox);
assert.equal(elements.get('branch-memo').hidden, true);
assert.equal(elements.get('branch-memo-text').textContent, '');

// A literature outcome applies to test_scope only; target_prediction is the frozen
// reference it was linked from. A CONSISTENT row whose scope is far narrower than the
// prediction must not read as if the whole prediction were confirmed.
const scopedTest = {
  prediction_index: 2, outcome: 'CONSISTENT', comparability: 'COMPARABLE', discriminates: 'UNASSESSED',
  target_prediction: '모든 시험 재료에서 공기 흐름을 늘리면 건조 속도가 빨라진다.',
  test_scope: '밀폐 챔버에서 같은 종이 시료를 두 송풍 설정으로 건조한 조건에 한정한다.',
  focal_expectation: '송풍을 높였을 때 종이 시료가 더 빨리 마른다.',
  competing_expectation: '습도 변화만으로 관찰한 차이를 설명할 수 있다.', competing_outcome: 'NOT_TESTED',
  alternative_index: 0, reasoning: '같은 종류의 시료가 높은 송풍 설정에서 먼저 말랐다.',
  limitation: '송풍 설정별로 습도를 비교한 기록이 없다.', evidence_links: []};
sandbox.fixture = {name: 'cross.json', case: 'cross', arm: 'research', question,
  status: 'COMPLETED', process_state: 'STOPPED', models: {codex: 'gpt-exact', claude: 'claude-exact'},
  generations: 1, completed_generations: 1, provider_calls: 2, claims: [],
  steps: [{id: 'g1:cross:codex', generation: 1, phase: 'cross', lane: 'codex', model_id: 'gpt-exact',
    status: 'DONE', attempts: [], content: {literature_tests: [scopedTest], insights: [], objections: [],
      unresolved_contradictions: []}}]};
elements.get('detail-body').replaceChildren();
vm.runInContext('S.doc=fixture; S.steps=fixture.steps; crossDetail(S.steps[0], $("detail-body"));', sandbox);
const card = text(elements.get('detail-body'));
const at = needle => { const i = card.indexOf(needle); assert.notEqual(i, -1, needle + ' is not rendered'); return i; };
// The badge itself carries the scope limit, so it cannot be read as a bare "matches observation".
assert.match(card, /이 대조 범위에서 일치/);
assert.doesNotMatch(card, /(^|[^ ])관측과 일치/);
// The comparison scope is stated before the frozen prediction it was linked from.
assert.ok(at(scopedTest.test_scope) < at(scopedTest.target_prediction), 'test_scope must precede target_prediction');
assert.ok(at('이 판정이 적용되는 대조 범위') < at(scopedTest.target_prediction), 'scope heading must precede target_prediction');
// The prediction is labelled as the linked original, not as what was judged.
assert.match(card, /연결된 원래 예측 P3 · 전체 판정 아님/);
assert.match(card, /각 판정은 카드에 적힌 대조 범위에만 적용되며/);
assert.match(text(vm.runInContext('summaryOf(S.steps[0])', sandbox)), /문헌 대조 범위:.*일치 1/);

// Runs sharing one case and arm must stay selectable: the document name is visible,
// not only in the title attribute.
sandbox.runs = [
  {name: 'revised-proposal.json', case: 'correction', arm: 'proposal', document_kind: 'single_proposal',
   question, status: 'COMPLETED', process_state: 'STOPPED', failed_steps: 0},
  {name: 'original-proposal.json', case: 'correction', arm: 'proposal', document_kind: 'single_proposal',
   question, status: 'COMPLETED', process_state: 'STOPPED', failed_steps: 0}];
vm.runInContext('S.runs=runs; S.name=null; renderRuns();', sandbox);
const runItems = descendants(elements.get('run-list')).filter(n => String(n.className).startsWith('run-item'));
assert.equal(runItems.length, 2);
const runLabels = runItems.map(text);
assert.equal(new Set(runLabels).size, 2, 'runs in one case and arm must not share a visible label');
assert.ok(runLabels.some(l => l.includes('revised-proposal')));
assert.ok(runLabels.some(l => l.includes('original-proposal')));
assert.ok(runLabels.every(l => l.includes('단일 후속 제안')), 'the arm stays readable next to the name');
const options = elements.get('run-select').children.flatMap(og => og.children);
assert.equal(new Set(options.map(text)).size, 2, 'mobile picker options must be distinguishable');
assert.deepEqual(options.map(o => o.value), ['revised-proposal.json', 'original-proposal.json']);
// Rereading stays visible as preparation, with the actual request, complete quote,
// reader attempt and bounded no-addition reason. It never fabricates council nodes.
const rawQuote = 'Methods\n<script>literal source text</script>\nA complete matching paragraph.';
const request = {claim_id: 'E1', query: 'matching paragraph', purpose: 'Confirm the measurement definition.'};
sandbox.fixture = {name: 'reread.json', case: 'reread', arm: 'continuation', question,
  status: 'SOURCE_CONTEXT', process_state: 'ALIVE', models: {codex: 'gpt-exact', claude: 'claude-exact'},
  generations: 1, completed_generations: 0, provider_calls: 1, steps: [],
  claims: [{claim_id: 'E1', statement: 'Source evidence', paper_id: 'paper'}],
  source_context: {phase: 'INTERPRETING', requests: [request], search_results: [{request_index: 0,
    total_matches: 4, existing_matches: 1, duplicate_matches: 0, omitted_matches: 1, omitted_by_budget: 1, match_indices: [0]}],
    matches: [{path: 'docs/papers/paper/text.md', char_start: 10, char_end: 80, quote: rawQuote}],
    attempts: [{attempt_index: 1, status: 'RUNNING', model_id: 'gpt-exact'}], added_claim_ids: []}};
vm.runInContext('S.doc=fixture; S.steps=fixture.steps; S.runs=[fixture]; renderRuns(); renderHeader(); renderSteps();', sandbox);
assert.match(text(elements.get('run-pill')), /원문 재독/);
assert.ok(descendants(elements.get('run-pill')).some(n => n.className === 'dot RUNNING'));
assert.doesNotMatch(text(elements.get('run-list')), /0\/1/);
const sourceButton = descendants(elements.get('run-facts')).find(n => n.className === 'source-open');
assert.ok(sourceButton?.onclick);
sourceButton.onclick();
assert.equal(vm.runInContext('S.selType', sandbox), 'source');
assert.match(text(elements.get('detail-body')), /Confirm the measurement definition/);
assert.match(text(elements.get('detail-body')), /검색 개수 제한으로 제외 1/);
const quoted = descendants(elements.get('detail-body')).find(n => n.tag === 'blockquote');
assert.equal(quoted.textContent, rawQuote);
assert.equal(quoted.children.length, 0, 'source text must stay literal');
const fold = descendants(elements.get('detail-body')).find(n => n.className === 'fold source-match');
fold.open = true; elements.get('detail-body').scrollTop = 61;
vm.runInContext('renderDetail(true)', sandbox);
assert.equal(descendants(elements.get('detail-body')).find(n => n.className === 'fold source-match').open, true);
assert.equal(elements.get('detail-body').scrollTop, 61);

sandbox.fixture.status = 'PARTIAL'; sandbox.fixture.source_context.failure_class = 'FileNotFoundError';
sandbox.fixture.source_context.failure_detail = 'Local source file is missing.';
sandbox.fixture.source_context.attempts[0].status = 'STALLED';
vm.runInContext('renderHeader(); renderDetail(true);', sandbox);
assert.match(text(elements.get('alert')), /읽기 오류는 근거가 없다는 뜻이 아닙니다/);
assert.match(text(elements.get('detail-body')), /Local source file is missing/);
assert.match(text(elements.get('detail-body')), /프로세스 종료/);

sandbox.fixture.status = 'NO_NEW_EVIDENCE';
Object.assign(sandbox.fixture.source_context, {phase: 'NO_NEW_EVIDENCE', stop_reason: 'NO_LITERAL_MATCH',
  failure_class: '', failure_detail: '', search_results: [], matches: [], attempts: [],
  summary: 'No new paragraph adopted.', unresolved: ['The starting humidity remains unknown.']});
vm.runInContext('renderRuns(); renderHeader(); renderSteps(); renderDetail(true);', sandbox);
assert.equal(nodeCount(), 0); assert.equal(rows().length, 0);
assert.match(text(elements.get('steps-meta')), /새 세대 실행 없음/);
assert.doesNotMatch(text(elements.get('steps-meta')), /0\/0/);
assert.match(text(elements.get('alert')), /논문 전체에 근거가 없거나 연구 질문이 해결됐다는 뜻은 아닙니다/);
assert.ok(descendants(elements.get('run-pill')).some(n => n.className === 'dot NO_NEW_EVIDENCE'));
assert.match(text(elements.get('detail-body')), /starting humidity remains unknown/);

sandbox.fixture.status = 'COMPLETED'; sandbox.fixture.completed_generations = 1;
sandbox.fixture.claims.push({claim_id: 'CTX-001', statement: 'Measurement context', paper_id: 'paper', verbatim_quote: rawQuote});
Object.assign(sandbox.fixture.source_context, {phase: 'READY', stop_reason: '', summary: 'Context adopted.', added_claim_ids: ['CTX-001']});
vm.runInContext('renderHeader(); renderDetail(true);', sandbox);
assert.match(text(elements.get('detail-body')), /같은 논문의 발췌 보완/);
assert.match(text(elements.get('detail-body')), /CTX-001/);
elements.get('detail-body').replaceChildren();
sandbox.crossFixture = {generation: 0, lane: 'codex', content: {literature_tests: [scopedTest],
  source_context_requests: [request], objections: [], insights: [], unresolved_contradictions: []}};
vm.runInContext('crossDetail(crossFixture, $("detail-body"));', sandbox);
assert.match(text(elements.get('detail-body')), /문헌 대조 1건/);
assert.match(text(elements.get('detail-body')), /원문 재독 요청/);
assert.match(text(elements.get('detail-body')), /이 기록만으로 원문 조회가 실행된 것은 아닙니다/);
// The connected map groups known publication identity across excerpts and full
// text, follows saved citation links, and keeps pending reading visibly pending.
Object.assign(sandbox.fixture, {run_id: 'current', status: 'COMPLETED', process_state: 'STOPPED',
  continuation: {source_run_id: 'previous', evidence_changes: {added: ['CTX-001'], changed: [], removed: []}},
  claims: [
    {claim_id: 'E1', statement: 'Original observation', paper_id: 'excerpt.md', source_locator: {path:'excerpt.md'}, verbatim_quote:'Original.'},
    {claim_id: 'CTX-001', statement: 'New context', paper_id: 'acquired/text.txt', source_locator: {path:'acquired/text.txt'},
      source_document: {doi:'10.0000/example',title:'Drying chamber <script>literal</script>'}, verbatim_quote:rawQuote},
    {claim_id: 'E2', statement:'Different paper',paper_id:'other-paper.md',verbatim_quote:'Other observation.'},
  ],
  steps: ['proposal','cross'].flatMap(phase => ['codex','claude'].map(lane => ({
    id:`g4:${phase}:${lane}`,generation:4,phase,lane,model_id:lane,status:'DONE',attempts:[],
    content: phase === 'proposal' ? {mechanism:'A bounded interpretation.',scope:'Drying chamber',evidence_links:lane === 'codex' ? ['E1'] : ['E2']} : {
      literature_tests:[],objections:[{target_assertion:'Claim',objection:'A condition remains unresolved.',alternative_explanation:'Alternative',evidence_links:['CTX-001']}],
      insights:[],unresolved_contradictions:[],source_context_requests:[request]},
  }))),
});
Object.assign(sandbox.fixture.source_context,{version:2, phase:'READY', active_batch:1,
  limits:{reading_batches:3}, stop_reason:'READING_BUDGET',
  batches:[{batch_index:0,phase:'COMPLETED',summary:'First reading.',unresolved:[]},{batch_index:1,phase:'COMPLETED',summary:'Reformulated reading.',unresolved:['A remaining issue.']}],
  documents:[{original_path:'excerpt.md',path:'acquired/text.txt',scope:'FULL_TEXT',status:'ACQUIRED',doi:'10.0000/example',title:'Drying chamber <script>literal</script>'}],
  pending_requests:[{claim_id:'E1',query:'unexecuted methods query',purpose:'Still needs reading.'}],
  attempts:[{attempt_index:1,batch_index:0,status:'SUCCEEDED',model_id:'codex'}],
  search_results:[{request_index:0,batch_index:0,search_method:'ranked_terms',query_terms:['drying','humidity'],total_matches:2,existing_matches:1,duplicate_matches:0,omitted_matches:0,omitted_by_budget:0,match_indices:[]}],
});
sandbox.runSet = [{name:'previous.json',run_id:'previous'}, {name:'next.json',run_id:'next',parent_run_id:'current'}];
vm.runInContext('S.doc=fixture; S.name=fixture.name; S.steps=fixture.steps; S.runs=runSet; S.sel=null; S.filter=null; S.mapPaper=null; renderHeader(); renderSteps();',sandbox);
assert.equal(vm.runInContext('paperGroups().length',sandbox),2);
assert.match(text(elements.get('map-lineage')),/previous.*reread.*next/);
assert.match(text(elements.get('map-reading')),/2\/3차/);
assert.match(text(elements.get('map-threads')),/아직 실행하지 않은 읽기.*Still needs reading/);
assert.match(text(elements.get('papers-meta')),/2개 출처/);
const paperButton = descendants(elements.get('paper-map')).find(n=>n.dataset?.paper === 'doi:10.0000/example');
assert.ok(paperButton?.onclick);
paperButton.onclick();
assert.equal(vm.runInContext('S.selType',sandbox),'paper');
assert.match(text(elements.get('detail-body')),/Drying chamber <script>literal<\/script>/);
assert.equal(descendants(elements.get('detail-body')).filter(n=>n.tag==='script').length,0);
assert.equal(descendants(elements.get('detail-body')).find(n=>n.tag==='a').href,'https://doi.org/10.0000/example');
assert.equal(vm.runInContext('mapRelatedStep(S.steps[0])',sandbox),true);
assert.equal(vm.runInContext('mapRelatedStep(S.steps[1])',sandbox),false);
assert.match(text(elements.get('detail-body')),/E1.*CTX-001/);
elements.get('map-reset').onclick();
assert.equal(vm.runInContext('S.mapPaper',sandbox),null);
assert.equal(vm.runInContext('mapRelatedStep(S.steps[1])',sandbox),true);
vm.runInContext('select("source_context","source")',sandbox);
assert.match(text(elements.get('detail-body')),/2\/3차/);
assert.match(text(elements.get('detail-body')),/원문 텍스트/);
assert.match(text(elements.get('detail-body')),/용어 검색 후보/);
assert.match(text(elements.get('detail-body')),/실행하지 않은 후속 요청.*unexecuted methods query/);
assert.doesNotMatch(text(elements.get('detail-body')),/과학적 지지 강도입니다/);
// Next-action selection and archived readings belong to the saved research;
// they must not hide completed councils or turn a stopping choice into proof.
Object.assign(sandbox.fixture, {adaptive_research:true, status:'PLANNING', process_state:'ALIVE',
  population:{'HG-parent':{generation:4,lane:'codex',parent_ids:[]}},
  source_context_history:[{...sandbox.fixture.source_context, generation:4, summary:'Earlier reading preserved.'}],
  research_decisions:[{generation:5,phase:'PLANNING',planner_lane:'codex',attempts:[{status:'RUNNING',model_id:'gpt-exact'}]}],
});
vm.runInContext('S.sel=null; S.mapGeneration=4; S.runs=[fixture]; receive(fixture,true); renderRuns();',sandbox);
assert.match(text(elements.get('run-pill')),/다음 행동 선택 중/);
assert.match(text(elements.get('run-list')),/다음 행동 선택 중/);
assert.equal(rows().length,4);
const planningNode = descendants(elements.get('map-reading')).find(n=>n.dataset?.decision==='5');
assert.ok(planningNode?.onclick);
planningNode.onclick();
assert.match(text(elements.get('detail-body')),/다음 행동 선택/);
assert.match(text(elements.get('detail-body')),/응답 대기/);
assert.doesNotMatch(text(elements.get('detail-body')),/응답 저장/);

// Changing only the decision is enough for polling to refresh its detail.
Object.assign(sandbox.fixture.research_decisions[0], {phase:'COMPLETED',reading_index:0,
  decision:{action:'REREAD',parent_candidate_id:'HG-parent',reason:'Read <script>literal</script> methods.',source_context_requests:[request],unresolved:['A mechanism remains untested.']},
  attempts:[{status:'SUCCEEDED',model_id:'gpt-exact'}]});
vm.runInContext('receive(fixture,false)',sandbox);
assert.match(text(elements.get('detail-body')),/Read <script>literal<\/script> methods/);
assert.equal(descendants(elements.get('detail-body')).filter(n=>n.tag==='script').length,0);
assert.match(text(elements.get('detail-body')),/HG-parent/);
const parentButton = descendants(elements.get('detail-body')).find(n=>text(n).includes('부모 가설 열기') && n.tag==='button');
assert.ok(parentButton?.onclick);
await parentButton.onclick();
assert.equal(vm.runInContext('S.sel',sandbox),'g4:proposal:codex');
vm.runInContext('select("5","decision")',sandbox);
const readLink = descendants(elements.get('detail-body')).find(n=>n.tag==='button' && text(n)==='이 선택에서 실행한 원문 읽기 열기');
readLink.onclick();
assert.equal(vm.runInContext('S.selType',sandbox),'source_history');
assert.match(text(elements.get('detail-body')),/Earlier reading preserved/);
assert.match(text(elements.get('detail-kicker')),/5세대 전/);

sandbox.fixture.status='NO_NEW_EVIDENCE';
vm.runInContext('renderHeader(); renderSteps();',sandbox);
assert.equal(rows().length,4,'a no-addition reading must retain already completed councils');
sandbox.fixture.status='STOPPED'; sandbox.fixture.stop_reason='The available comparisons cannot decide the mechanism.';
sandbox.fixture.research_decisions.push({generation:6,phase:'STOPPED',planner_lane:'codex',attempts:[{status:'SUCCEEDED',model_id:'gpt-exact'}],
  decision:{action:'STOP',parent_candidate_id:'',reason:sandbox.fixture.stop_reason,source_context_requests:[],unresolved:['More discriminating evidence is needed.']}});
vm.runInContext('S.sel=null; S.mapGeneration=null; receive(fixture,false); renderRuns();',sandbox);
assert.equal(rows().length,4);
assert.equal(nodeCount(),4);
assert.match(text(elements.get('alert')),/The available comparisons cannot decide/);
assert.match(text(elements.get('alert')),/가설의 입증/);
assert.match(text(elements.get('map-reading')),/앞선 선택 1건/);
const stopNode = descendants(elements.get('map-reading')).find(n=>n.dataset?.decision==='6');
stopNode.onclick();
assert.match(text(elements.get('detail-body')),/More discriminating evidence is needed/);
assert.doesNotMatch(text(elements.get('detail-body')),/부모 가설 열기/);
// A reader follows the selected candidate's real parent, including a different
// model lane. A changed narrative must refresh even when execution did not move.
const storyProposal = (g, lane, mechanism) => ({id:`g${g}:proposal:${lane}`, generation:g,
  phase:'proposal',lane,model_id:lane,status:'DONE',attempts:[],content:{mechanism,
  scope:'A reported condition',verdict_candidate:'CONDITIONAL',confidence:0.9,
  strongest_counterargument:'The causal link remains unmeasured.',evidence_links:[]}});
sandbox.story = {name:'story.json',run_id:'story',question:'How did the explanation change?',
  status:'COMPLETED',process_state:'STOPPED',models:{codex:'codex',claude:'claude'},
  generations:3,completed_generations:3,provider_calls:12,claims:[],updated_at:'2026-01-01T12:00:00Z',
  interpretation:'현재 핵심은 조건부입니다.\n\n처음 설명에서 측정 범위를 좁혔습니다.',
  population:{a:{generation:0,lane:'codex',parent_ids:[]},b:{generation:1,lane:'codex',parent_ids:['a']},
    c:{generation:1,lane:'claude',parent_ids:['a']},d:{generation:2,lane:'codex',parent_ids:['c']},
    e:{generation:2,lane:'claude',parent_ids:['c']}},
  steps:[storyProposal(0,'codex','Initial explanation.'),storyProposal(1,'codex','Unselected sibling.'),
    storyProposal(1,'claude','Selected parent explanation.'),storyProposal(2,'codex','Current conditional explanation.'),
    storyProposal(2,'claude','A distinct current explanation.'),
    {id:'g2:cross:claude',generation:2,phase:'cross',lane:'claude',model_id:'claude',status:'DONE',attempts:[],
      content:{objections:[{target_assertion:'Current conditional explanation.',objection:'A remaining objection.',evidence_links:[]}],insights:[],literature_tests:[],unresolved_contradictions:[]}}]};
vm.runInContext('S.runs=[story]; S.sel=null; S.conclusionStep=null; receive(story,true);',sandbox);
assert.equal(vm.runInContext('conclusionPath(S.steps.find(s=>s.id==="g2:proposal:codex")).map(x=>x.id).join(",")',sandbox),'a,c,d');
assert.match(text(elements.get('conclusion-path')),/Selected parent explanation/);
assert.doesNotMatch(text(elements.get('conclusion-path')),/Unselected sibling/);
assert.match(text(elements.get('conclusion-current')),/A distinct current explanation/);
assert.doesNotMatch(text(elements.get('conclusion-current')),/0\.9|입증 완료|승자/);
assert.match(text(elements.get('conclusion-path')),/The causal link remains unmeasured/);
const peerLink = descendants(elements.get('conclusion-path')).find(n=>n.tag==='button' && text(n)==='Claude가 이 설명에 남긴 검토');
peerLink.onclick();
assert.equal(vm.runInContext('S.sel',sandbox),'g2:cross:claude');
sandbox.story.interpretation='갱신된 핵심 해설입니다.\n\n모델 응답은 그대로입니다.';
vm.runInContext('S.sel=null; receive(story,false);',sandbox);
assert.match(text(elements.get('conclusion-guide')),/갱신된 핵심 해설/);
assert.doesNotMatch(text(elements.get('conclusion-guide')),/현재 핵심은 조건부/);
sandbox.story.population.a.parent_ids=['outside'];
sandbox.story.population.outside={generation:-1,lane:'claude',source_run_id:'outside-run',parent_ids:[]};
vm.runInContext('renderConclusions();',sandbox);
assert.equal(vm.runInContext('conclusionPath(S.steps.find(s=>s.id==="g2:proposal:codex"))[0].id',sandbox),'outside');
assert.match(text(elements.get('conclusion-path')),/이전 연구에서 이어온 설명/);
// A known source can still be opened if this branch omitted its parent metadata.
sandbox.story.continuation={source_run_id:'outside-run'};
sandbox.openedParent='';
const missingParentLink = vm.runInContext('S.runs.push({name:"outside.json",run_id:"outside-run"}); ancestorButton("missing-parent",undefined);',sandbox);
vm.runInContext('selectRun=async name=>{openedParent=name;};',sandbox);
await missingParentLink.onclick();
assert.equal(sandbox.openedParent,'outside.json');
console.log('Research monitor rendering passed, including conclusion ancestry and preserved research details.');
