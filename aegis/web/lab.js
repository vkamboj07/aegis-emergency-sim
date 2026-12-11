/* ====================================================================== *
 * Under the hood: one tab per course topic, drawn from the live simulation.
 * The data comes from /api/sessions/{id}/insight (aegis/core/insight.py).
 * ====================================================================== */

const LAB_TABS = [
  ['search', 'Search', 'Search and heuristics'],
  ['csp', 'Constraints', 'Constraint satisfaction'],
  ['rules', 'Rules & logic', 'Knowledge and logic'],
  ['agents', 'Agents', 'Intelligent agents'],
  ['planning', 'Planning', 'Planning'],
  ['fuzzy', 'Fuzzy urgency', 'Approximate reasoning'],
  ['fairness', 'Fairness', 'Responsible AI'],
];
let labTab = 'search';
let labData = null;
let labTimer = null;

function labSetOpen(on) {
  el('lab').hidden = !on;
  el('lab-toggle').hidden = on;
  clearInterval(labTimer);
  if (on) {
    labRefresh();
    labTimer = setInterval(labRefresh, 1500);
  }
}

async function labRefresh() {
  if (!api.id || el('lab').hidden) return;
  try {
    labData = await request(`/api/sessions/${api.id}/insight`);
    renderLab();
  } catch (e) {
    el('lab-body').innerHTML = `<p class="lab-note">Could not load: ${escape(e.message)}</p>`;
  }
}

function renderLab() {
  if (!labData) return;
  const close = h('button', { class: 'lab-close', type: 'button', text: 'Close ✕', onclick: () => labSetOpen(false) });
  el('lab-tabs').replaceChildren(...LAB_TABS.map(([key, label]) => {
    const b = h('button', { class: `lab-tab${key === labTab ? ' on' : ''}`, type: 'button', text: label });
    b.addEventListener('click', () => { labTab = key; renderLab(); });
    return b;
  }), close);
  const views = { search: labSearch, csp: labCsp, rules: labRules, agents: labAgents,
                  planning: labPlanning, fuzzy: labFuzzy, fairness: labFairness };
  el('lab-body').innerHTML = views[labTab](labData);
}

const pct = (x) => Math.max(0, Math.min(100, x * 100)).toFixed(1);

function labSearch(d) {
  const s = d.search;
  const max = Math.max(...s.rows.map((r) => r.nodes), 1);
  const bars = s.rows.map((r) => `
    <div class="bar-row${r.algorithm === 'A*' ? ' best' : ''}">
      <span class="bar-label">${escape(r.algorithm)}</span>
      <span class="bar"><i style="width:${pct(r.nodes / max)}%"></i></span>
      <span class="bar-value">${r.nodes} nodes · ${r.distance_km === null ? 'no route' : `${r.distance_km} km`}</span>
    </div>`).join('');
  return `
    <p class="lab-caption">Four searches on the trip from <b>${escape(s.start)}</b> to <b>${escape(s.goal)}</b>.
      Shorter bars searched fewer nodes. All four find the same shortest distance; they differ in how much they search.</p>
    ${bars}
    <p class="lab-caption">A* uses straight-line distance as its heuristic. It never overestimates: it is admissible on
      <b>${s.heuristic.admissible} of ${s.heuristic.roads}</b> roads (shortest possible ratio ${s.heuristic.min_ratio}).</p>`;
}

function labCsp(d) {
  const c = d.csp;
  if (!c) return '<p class="lab-caption">Nothing has been allocated yet. Dispatch an incident to see the constraint problem.</p>';
  const rows = Math.max(c.incidents.length, c.vehicles.length, 1);
  const H = rows * 46 + 20;
  const yInc = (i) => 30 + i * 46;
  const yVeh = (j) => 30 + j * 46;
  const colourOf = {};
  let lines = '';
  c.incidents.forEach((inc, i) => {
    const doms = c.domains[String(inc.id)] || [];
    doms.forEach((name) => {
      const j = c.vehicles.indexOf(name);
      if (j < 0) return;
      const served = c.assignment[String(inc.id)] === name;
      lines += `<line x1="170" y1="${yInc(i)}" x2="430" y2="${yVeh(j)}"
        stroke="${served ? '#2a8354' : '#c5ccd9'}" stroke-width="${served ? 3.5 : 1.2}"
        ${served ? '' : 'stroke-dasharray="4 4"'}/>`;
    });
  });
  const incNodes = c.incidents.map((inc, i) => `
    <g><circle cx="170" cy="${yInc(i)}" r="13" fill="#d62d2d"/>
    <text x="158" y="${yInc(i) - 2}" text-anchor="end" class="svg-label">${escape(inc.type)} · ${escape(inc.location)}</text>
    <text x="158" y="${yInc(i) + 12}" text-anchor="end" class="svg-small">urgency ${inc.urgency}</text></g>`).join('');
  const vehNodes = c.vehicles.map((name, j) => {
    const busy = Object.values(c.assignment).includes(name);
    return `<g><circle cx="430" cy="${yVeh(j)}" r="11" fill="${busy ? '#2a8354' : '#8a93a6'}"/>
      <text x="446" y="${yVeh(j) + 4}" class="svg-label">${escape(name)}</text></g>`;
  }).join('');
  return `
    <p class="lab-caption">Each incident may only go to the vehicles in its <b>domain</b> (dashed grey).
      The solver picks one vehicle per incident (thick green); forward checking removed
      <b>${c.pruned}</b> options and it searched <b>${c.nodes}</b> nodes.</p>
    <svg viewBox="0 0 600 ${H}" class="lab-svg" role="img" aria-label="Constraint problem">${lines}${incNodes}${vehNodes}</svg>`;
}

function labRules(d) {
  const r = d.rules;
  if (!r) return '<p class="lab-caption">No incident yet.</p>';
  const rows = r.rules.map((rule) => `
    <div class="rule-row ${rule.fires ? 'fires' : ''}">
      <div><b>${rule.fires ? '✔' : '✖'} ${escape(rule.name)}</b>
        <span class="lab-small">${rule.fires ? 'fires' : 'does not fire'}</span></div>
      ${rule.proof.length ? `<pre class="proof">${rule.proof.map(escape).join('\n')}</pre>` : ''}
    </div>`).join('');
  return `
    <p class="lab-caption">Latest incident: <b>${escape(r.incident.type)} in ${escape(r.incident.location)}</b>,
      ${r.incident.people} people. Facts: <code>${r.facts.map(escape).join(', ') || 'none'}</code>.
      Each rule is proved by backward chaining from its facts.</p>
    ${rows}
    <p class="lab-caption">The same rules as logic clauses (checked against the code by resolution in the tests):</p>
    <pre class="clauses">${r.clauses.map(escape).join('\n')}</pre>`;
}

function labAgents(d) {
  const stages = ['Idle', 'Driving to job', 'On scene', 'Returning to base', 'Broken down'];
  const cards = d.agents.map((a) => {
    const now = a.stage;
    const pills = stages.map((s) => `<span class="stage${s === now ? ' on' : ''}">${s}</span>`).join('');
    const perceive = a.perceive_road_closed_ahead ? 'road ahead closed' : 'road clear';
    return `
      <div class="agent-card">
        <div class="agent-head"><b>${escape(a.name)}</b>
          <span class="lab-small">${escape(a.kind)}${a.algorithm ? ` · route by ${escape(a.algorithm)}` : ''}</span></div>
        <div class="stages">${pills}</div>
        <div class="lab-small">perceive: ${perceive} · decide: ${a.replans} replan(s)${a.backtrack ? ' · turning back' : ''}
          · act: ${a.moving ? `${a.remaining_km} km to go` : 'stationary'}</div>
      </div>`;
  }).join('');
  const peas = `<table class="peas">
    <thead><tr><th>Agent</th><th>Performance</th><th>Actuators</th><th>Sensors</th></tr></thead>
    <tbody>${d.peas.map((p) => `<tr><td>${escape(p.agent)}</td><td>${escape(p.performance)}</td>
      <td>${escape(p.actuators)}</td><td>${escape(p.sensors)}</td></tr>`).join('')}</tbody></table>`;
  return `<p class="lab-caption">Each vehicle runs perceive → decide → act on every tick.</p>
    <div class="agent-grid">${cards}</div>${peas}`;
}

function labPlanning(d) {
  if (!d.planning.length) return '<p class="lab-caption">No incidents yet.</p>';
  const rows = d.planning.map((p) => {
    const waited = Math.min(6, p.waited_h) / 6;
    const note = p.status === 'resolved' ? 'resolved'
      : p.raised ? 'severity raised by the planner'
      : p.next_escalation_h === null ? 'top severity' : `raised in ${p.next_escalation_h} h`;
    return `<tr><td>#${p.id} ${escape(p.type)} · ${escape(p.location)}</td>
      <td>${p.severity}</td>
      <td><span class="bar small"><i style="width:${pct(waited)}%"></i></span> ${p.waited_h} h</td>
      <td class="lab-small">${note}</td></tr>`;
  }).join('');
  return `<p class="lab-caption">An incident still waiting after <b>2 hours</b> gains one severity level (up to 5),
    and the allocator runs again. Bars show hours waited, up to 6.</p>
    <table class="live-table"><thead><tr><th>Incident</th><th>Severity</th><th>Waited</th><th>Planner</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function curveSvg(name, curves, value, xMax) {
  const W = 300, H = 110, pad = 14;
  const colours = ['#2a8354', '#e28c00', '#d62d2d'];
  let paths = '';
  Object.entries(curves).forEach(([cat, c], k) => {
    const pts = c.x.map((x, i) => `${pad + (x / xMax) * (W - 2 * pad)},${H - pad - c.y[i] * (H - 2 * pad)}`).join(' ');
    paths += `<polyline points="${pts}" fill="none" stroke="${colours[k % 3]}" stroke-width="2"/>`;
  });
  const mx = pad + (Math.min(value, xMax) / xMax) * (W - 2 * pad);
  return `<svg viewBox="0 0 ${W} ${H}" class="curve" role="img" aria-label="${name} membership">
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#8a93a6"/>
    ${paths}
    <line x1="${mx}" y1="${pad}" x2="${mx}" y2="${H - pad}" stroke="#1f6feb" stroke-dasharray="3 3"/>
    <text x="${pad}" y="${H - 2}" class="svg-small">${name}</text>
    <text x="${W - pad}" y="${H - 2}" text-anchor="end" class="svg-small">${xMax}</text></svg>`;
}

function labFuzzy(d) {
  const f = d.fuzzy;
  if (!f.incident) return '<p class="lab-caption">No incident yet.</p>';
  const v = f.values;
  const charts = [
    curveSvg('severity', f.curves.severity, v.severity, 5),
    curveSvg('people', f.curves.people, v.people, 600),
    curveSvg('hours waiting', f.curves.wait, v.wait, 10),
  ].join('');
  const legend = Object.entries(f.memberships).map(([input, cats]) =>
    `<span class="lab-small">${input}: ${Object.entries(cats).map(([c, m]) => `${c} ${pct(m)}%`).join(' · ')}</span>`).join('<br>');
  const rules = f.firing.map(([name, strength, out]) =>
    `<div class="rule-row fires"><b>${escape(name)}</b> → ${escape(out)} <span class="lab-small">strength ${pct(strength)}%</span></div>`).join('')
    || '<p class="lab-small">No rule fires strongly; the default score applies.</p>';
  return `
    <p class="lab-caption">Latest urgent incident: <b>${escape(f.incident.type)} in ${escape(f.incident.location)}</b>.
      Each value belongs to vague categories to a degree (the dashed line is this incident). Rules combine those degrees;
      the centre of gravity of the result is the urgency score.</p>
    <div class="curves">${charts}</div>
    <p class="lab-small">${legend}</p>
    ${rules}
    <div class="score"><span>urgency</span><span class="bar"><i style="width:${pct(f.score / 100)}%"></i></span><b>${f.score}</b></div>`;
}

function labFairness(d) {
  const fr = d.fairness;
  if (!fr) return '<p class="lab-caption">Fairness data is not available.</p>';
  const max = Math.max(...fr.rows.map((r) => r.response_h || 0), 1);
  const rows = fr.rows.map((r) => `
    <div class="bar-row${r.flagged ? ' flag' : ''}">
      <span class="bar-label">${escape(r.city)}</span>
      <span class="bar"><i style="width:${pct((r.response_h || 0) / max)}%"></i></span>
      <span class="bar-value">${r.response_h === null ? '—' : `${r.response_h.toFixed(1)} h`}</span>
    </div>`).join('');
  return `<p class="lab-caption">Response time from the base for one standard incident at each place in the network.
    Response follows distance (correlation ${fr.summary.distance_response_correlation}).
    Red bars are more than 1.5 × the median.</p>${rows}`;
}
