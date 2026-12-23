const get = (id) => document.getElementById(id);
const dialog = document.querySelector('dialog');

function reset() {
  get('agent').selectedIndex = get('status').selectedIndex = 0;
  render();
}
async function refresh() {
  try {
    const response = await fetch('/api/runs');
    if (!response.ok) throw new Error('Unavailable');
    const next = await response.json();
    get('sync').textContent =
      `Local · Updated ${new Date().toLocaleTimeString()}`;
    live = next;
    const reviews = await fetch('/api/reviews');
    if (reviews.ok) showReviews(await reviews.json());
    else
      get('reviews').textContent =
        'Restart the dashboard server to enable code review.';
    if (view === 'Repositories') await refreshProjects();
    if (!demo) render();
  } catch {
    get('sync').textContent = 'Offline · Showing last available data';
  }
}
window.addEventListener('DOMContentLoaded', () => {
  document.querySelector('nav').onclick = (event) => {
    const button = event.target.closest('button');
    if (button) {
      view = button.dataset.view;
      if (view === 'Repositories') refreshProjects();
      if (
        view === 'Test Reliability' ||
        reviewView() ||
        view === 'Repositories'
      )
        demo = false;
      reset();
    }
  };
  get('rows').onclick = (event) => {
    const button = event.target.closest('button');
    if (button) details(visible[button.dataset.index]);
  };
  get('agents').onclick = (event) => {
    const button = event.target.closest('button');
    if (button) {
      get('agent').selectedIndex = Number(button.dataset.index) + 1;
      render();
    }
  };
  get('demo').onclick = () => {
    if (view === 'Test Reliability' || reviewView() || view === 'Repositories')
      view = 'Overview';
    demo = !demo;
    reset();
  };
  get('refresh').onclick = refresh;
  get('mark').onclick = () => {
    visible.forEach((row) => localStorage.setItem(key(row), 'read'));
    render();
  };
  for (const id of ['range', 'agent', 'status']) get(id).onchange = render;
  refresh();
  setInterval(refresh, 30000);
});
const escape = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const date = (time) =>
  new Date(time).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
const pill = (status) =>
  `<b class="pill ${escape(status)}">${escape(status)}</b>`;
const key = (row) =>
  `nightshift:${demo ? 'demo' : 'real'}:${row.id}:${row.time}:${row.status}`;
const unread = (row) => !localStorage.getItem(key(row));
let view = 'Overview';
let demo = false;
let live = { runs: [], warnings: [], nightly: [] };
let visible = [];
const examples = [
  [
    'Build Agent',
    'Payments',
    'Failed',
    'Compilation failed · inspect the build log',
  ],
  ['Update Manager', 'NightShift', 'Applied', '1 dependency updated locally'],
  ['Test Agent', 'Orders', 'Completed', '156 tests passed'],
  ['Quality Agent', 'Payments', 'Completed', 'Quality gate passed'],
  [
    'Dependency Scanner',
    'NightShift',
    'Completed',
    '4 checked · 1 update found',
  ],
  [
    'Update Manager',
    'Inventory',
    'Deferred',
    'Release is less than seven days old',
  ],
].map(([agent, project, status, summary], i) => {
  const time = new Date(Date.now() - (i + 1) * 2700000).toISOString();
  const row = { agent, project, status, summary, time, id: `demo-${i}` };
  if (status === 'Applied')
    Object.assign(row, {
      changed: 1,
      checks: { Tests: 'Passed', SonarQube: 'Passed' },
      packages: [
        { name: 'semver', from: '7.8.5', to: '7.8.6', reason: 'Applied' },
      ],
    });
  return row;
});

function activity(runs) {
  const bars = Array.from({ length: 7 }, (_, i) => {
    const day = new Date();
    day.setDate(day.getDate() - 6 + i);
    const count = runs.filter(
      (row) => new Date(row.time).toDateString() === day.toDateString(),
    ).length;
    return { count, day: day.toLocaleDateString([], { weekday: 'short' }) };
  });
  const max = Math.max(1, ...bars.map((bar) => bar.count));
  return `<svg viewBox="0 0 238 112" role="img" aria-label="Runs per day over seven days"><text fill="#c9eadc" font-size="11" x="4" y="12">RUNS · LAST 7 DAYS</text>${bars
    .map(({ count, day }, i) => {
      const height = Math.max(3, (count * 50) / max);
      return `<g transform="translate(${i * 34 + 16} 0)"><rect x="-10" y="${88 - height}" width="20" height="${height}" rx="3" fill="${count ? '#9bf2ca' : '#75a493'}"/><text text-anchor="middle" y="${82 - height}" font-size="12" fill="white">${count || ''}</text><text text-anchor="middle" y="105" fill="#deeee6" font-size="11">${day}</text></g>`;
    })
    .join('')}</svg>`;
}

function sessionBrief(s) {
  const minutes = Math.floor((s.through - s.from) / 60000);
  const duration = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  const end = s.end ? date(s.end) : `last event ${date(s.through)}`;
  const changes = [
    s.files.length ? `Tirion documented ${s.files.join(', ')}` : '',
    s.packages.length ? `Updated ${s.packages.join(', ')}` : 'No dependency upgrades recorded',
    s.validated ? `Tests and SonarQube passed in ${s.validated} validation runs` : '',
  ].filter(Boolean).join(' · ');
  const outcomes = [`${s.completed} completed`, `${s.failed} failed`, `${s.deferred} deferred`];
  get('brief').innerHTML = `<div><small>Latest monitoring session · ${date(s.from)} – ${end}</small>
    <h2>${duration} · ${s.projects.length} repositories monitored</h2>
    <p>${escape(s.projects.join(' · '))}</p><p>Maintenance: ${outcomes.join(' · ')}</p>
    <p>NightShift: ${escape(changes)}</p>${s.recovery ? '<p>Recovery test: scanner resumed from a saved checkpoint.</p>' : ''}</div>`;
  return [['Maintenance completed', s.completed], ['Maintenance failures', s.failed],
    ['NightShift files documented', s.files.length], ['NightShift packages updated', s.packages.length]];
}

function briefing(rows, all) {
  if (!demo && live.session) return showMetrics(sessionBrief(live.session));
  const failed = rows.filter((row) => row.status === 'Failed');
  const changes = rows.reduce((sum, row) => sum + (row.changed ?? 0), 0);
  const latest = rows.find(
    (row) => row.agent === 'Update Manager' && row.project === 'NightShift',
  );
  const message = latest
    ? `Latest update run: ${latest.summary}.`
    : 'No NightShift update results in this period.';
  const title = `${rows.length} agent runs in this period`;
  const last = live.nightly.at(-1);
  const schedule = last
    ? `Last scheduler event: ${last.label} · ${date(last.time)}`
    : 'No scheduler history yet';
  get('brief').innerHTML =
    `<div><small>${demo ? 'Simulation' : 'NightShift · 02:00 UTC'}</small><h2>${title}</h2><p>${escape(message)}</p><p>${demo ? 'Example data only' : escape(schedule)}</p></div>${activity(all)}`;
  const cards = [
    ['Agents reporting', new Set(rows.map((row) => row.agent)).size],
    ['Total runs', rows.length],
    ['Failures', failed.length],
    ['Packages updated', changes],
  ];
  showMetrics(cards);
}

function showMetrics(cards) {
  get('metrics').innerHTML = cards
    .map(
      ([label, count]) =>
        `<div class="card"><span>${label}</span><strong>${count}</strong></div>`,
    )
    .join('');
}

function details(row) {
  localStorage.setItem(key(row), 'read');
  const steps = row.timeline ?? [{ time: row.time, label: row.summary }];
  const packages = row.packages ?? [];
  const checks = Object.entries(row.checks ?? {});
  get('detail').innerHTML =
    `${pill(row.status)}<h2>${escape(row.agent)}</h2><p>${escape(row.project)} · ${date(row.time)}</p><p>${escape(row.summary)}</p><div class="muted">${escape(row.id)} ${escape(row.mode)}</div>
    ${checks.length ? '<h3>Validation</h3>' : ''}${checks.map(([name, status]) => `<div class="line">${escape(name)} · ${escape(status)}</div>`).join('')}
    ${packages.length ? '<h3>Dependencies</h3>' : ''}${packages.map((p) => `<div class="line"><strong>${escape(p.name)}</strong>${escape(p.from || '—')} → ${escape(p.to || '—')}<br><span class="muted">${escape(p.reason)}</span></div>`).join('')}
    <h3>Execution timeline</h3>${steps.map((step) => `<div class="line"><time>${new Date(step.time).toLocaleTimeString()}</time>${escape(step.label)}</div>`).join('')}`;
  dialog.showModal();
  render();
}

let lastReviews;
let reviewRows;
function reviewView() {
  return view === 'Pending Approvals' || view === 'Code Review';
}
function showReviews(rows) {
  reviewRows = rows;
  const pendingOnly = view === 'Pending Approvals';
  const pending = rows.filter((row) => row.status === 'Pending');
  const signature = JSON.stringify([
    pendingOnly,
    rows.map((row) => [row.id, row.status, row.stage, row.updated]),
  ]);
  if (signature === lastReviews) return;
  lastReviews = signature;
  get('pending').textContent = pending.length;
  const items = pendingOnly ? pending : rows;
  const empty = pendingOnly
    ? 'All caught up. No pending approvals.'
    : 'No cleanup proposals yet.';
  const intro = pendingOnly
    ? 'Only proposals awaiting your decision. Find past decisions in Code Review.'
    : 'Generate a preview with <code>npm.cmd run beautify -- monitor.js</code>.';
  get('reviews').innerHTML =
    `<p class="muted">Review restructuring and test repairs. Tirion comments and eligible dependency updates are automatic.</p>
    <p>${intro} Approval queues automatic local edits after tests and SonarQube pass.</p>
    ${items.map(reviewCard).join('') || `<p class="empty">${empty}</p>`}`;
}
function reviewCard({
  id,
  status,
  proposal,
  created,
  decided,
  stage,
  updated,
  paused,
}) {
  const controls =
    status === 'Pending'
      ? `<button data-choice="Rejected">Reject</button><button data-choice="Approved">Approve proposal</button>`
      : '';
  const apply =
    status === 'Approved'
      ? `<p>${escape(stage || 'Queued')} ${updated ? date(updated) : ''}</p>${paused ? '<button data-choice="Retry">Retry validation</button>' : ''}`
      : '';
  const description =
    proposal.kind === 'tirion'
      ? `<strong>Tirion · Flaky test repair · line ${escape(proposal.line)}</strong><p>${escape(proposal.reason)}</p><p>Review the code carefully. Approval runs this test on your machine.</p>`
      : `<p>${proposal.documented.length} function comments · ${proposal.moved.length} helpers moved</p><p>${escape(proposal.moved.join(', '))}</p>`;
  const files = proposal.files
    .map(
      (
        file,
      ) => `<details><summary>${escape(file.file)} · ${file.before === null ? 'New module' : 'Compare source'}</summary><div class="compare">
    ${file.before === null ? '' : `<div><strong>Before</strong><pre>${escape(file.before)}</pre></div>`}
    <div><strong>Proposed</strong><pre>${escape(file.after)}</pre></div></div></details>`,
    )
    .join('');
  return `<article class="panel" data-review="${escape(id)}"><div class="tools"><h2>${escape(proposal.file)}</h2>${pill(status)}${controls}</div>
    <div class="report-body"><p class="muted">${date(created)} · ${escape(id.slice(0, 12))}${decided ? ` · Decision ${date(decided)}` : ''}</p>
    ${description}${files}${apply}</div></article>`;
}
get('reviews').onclick = async (event) => {
  const choice = event.target.dataset.choice;
  if (!choice) return;
  const id = event.target.closest('article').dataset.review;
  const message =
    choice === 'Rejected'
      ? 'Reject this exact proposal permanently?'
      : `${choice === 'Approved' ? 'Approve' : 'Retry'} this proposal? NightShift will apply it locally after tests and SonarQube pass.`;
  if (!confirm(message)) return;
  try {
    const response = await fetch(`/api/reviews/${id}/${choice}`, {
      method: 'POST',
      headers: { 'X-NightShift-Review': '1' },
    });
    if (!response.ok) throw new Error('Decision not saved');
  } catch {
    alert('Decision not saved. Refresh and check the proposal status.');
  }
  await refresh();
};

let projectSignature;
function projectCard(row) {
  const {
    project,
    status,
    step,
    tests,
    organizer,
    update,
    plan = [],
    reviews,
    findings = [],
  } = row;
  const pending = reviews.filter((item) => item.status === 'Pending').length;
  const packages = plan.map((item) => {
    const ai = [item.assessment, item.recommendation]
      .filter(Boolean)
      .map((note) => `Tirion ${note.risk ?? note.decision}: ${note.reason}`)
      .join(' · ');
    return `<p><strong>${escape(item.name)}</strong> ${escape(item.from)} → ${escape(item.to)} · ${escape(item.reason || 'Eligible')}<br>${escape(ai)}</p>`;
  });
  return `<article class="panel report-body" data-project="${escape(project)}">
    ${pill(status)} <h2>${escape(project)}</h2>
    <p>${escape(step)} · ${row.nightly ? 'Nightly' : 'On demand'} · ${row.ai ? 'AI requested' : 'Local rules'} · ${escape(row.revision?.slice(0, 12))}</p>
    <p>${escape(tests)} ${escape(update)}</p><p>${escape(organizer)}</p>
    <p class="muted">SonarQube key: <code>${escape(row.key)}</code></p>
    <button data-rerun="1">Load settings</button>
    <details><summary>${plan.length} dependencies · ${findings.length} test findings</summary>${packages.join('')}
    ${findings.map((f) => `<p>${escape(f.name)} · ${escape(f.state)} · ${escape(f.diagnosis?.reason)}</p>`).join('')}</details>
    <h3>Project approvals · ${pending} pending</h3>${reviews.map(reviewCard).join('') || '<p class="muted">No proposals.</p>'}</article>`;
}
let projectList = [];
async function refreshProjects() {
  try {
    const response = await fetch('/api/repositories');
    if (!response.ok) throw new Error('Unavailable');
    const rows = await response.json();
    const signature = JSON.stringify(rows);
    if (signature === projectSignature) return;
    projectList = rows;
    get('projectResults').innerHTML =
      rows.map(projectCard).join('') ||
      '<p class="empty">No managed repositories yet.</p>';
    projectSignature = signature;
  } catch {
    get('projectMessage').textContent =
      'Repository service unavailable. Restart the main dashboard.';
  }
}
async function submitProject(body) {
  const message = get('projectMessage');
  try {
    const response = await fetch('/api/repositories', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-NightShift-Repository': '1',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Rejected');
    message.textContent = 'Request accepted. Refresh to check progress.';
    await refreshProjects();
  } catch {
    message.textContent =
      'Not accepted. Check the GitHub URL, trust and current job status.';
  }
}
get('projectUrl').oninput = () => {
  get('trustProject').checked = false;
};
get('projectForm').onsubmit = async (event) => {
  event.preventDefault();
  const url = get('projectUrl').value.trim();
  if (
    !confirm(
      `Run trusted code from ${url} on this computer? The managed checkout is reused on subsequent runs.`,
    )
  )
    return;
  await submitProject({
    url,
    trusted: get('trustProject').checked,
    ai: get('projectAi').checked,
    nightly: get('projectNight').checked,
  });
  get('trustProject').checked = false;
};
get('projectResults').onclick = async (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  const project = button.closest('[data-project]').dataset.project;
  const url = `https://github.com/${project}`;
  if (button.dataset.rerun) {
    const row = projectList.find((item) => item.project === project);
    get('projectUrl').value = url;
    get('trustProject').checked = false;
    get('projectNight').checked = row.nightly;
    get('projectAi').checked = row.ai;
    get('projectUrl').focus();
    return;
  }
  const decision = button.dataset.choice;
  if (
    !decision ||
    !confirm(
      `${decision} for ${project}? Approval or retry runs project tests and may apply changes locally.`,
    )
  )
    return;
  await submitProject({
    url,
    id: button.closest('[data-review]').dataset.review,
    decision,
  });
};

function samples(title, outcomes) {
  const executed = outcomes.filter((value) => ['pass', 'fail'].includes(value));
  const failures = executed.filter((value) => value === 'fail').length;
  const rate = executed.length
    ? `${Math.round((100 * failures) / executed.length)}% failed`
    : 'Not measured';
  return `<div class="sample"><strong>${title}</strong><span>${rate}</span><div>${outcomes
    .map(
      (value, i) =>
        `<span class="sample-result ${value === 'fail' ? 'miss' : value === 'pass' ? 'hit' : ''}">${i + 1} · ${escape(value)}</span>`,
    )
    .join('')}</div></div>`;
}

function findingDetails(finding, report, after) {
  const repeat = after?.findings?.find(
    (item) => item.name === finding.name && item.file === finding.file,
  );
  let outcomes = repeat?.outcomes;
  if (
    !outcomes &&
    after?.status === 'Completed' &&
    after.total === 1 &&
    after.findings?.length === 0
  ) {
    outcomes = Array(after.count).fill('pass');
  }
  if (!after && report.verified) outcomes = Array(report.verified).fill('pass');
  const conflict = finding.errors.includes('EADDRINUSE');
  const change = report.change;
  const code = change
    ? `<div class="patch"><small>Verified edit · line ${escape(change.line)}</small><pre><del>− ${escape(change.before)}</del>\n<ins>+ ${escape(change.after)}</ins></pre></div>`
    : '';
  const errors = [...new Set(finding.errors)].join(', ');
  return `<div class="finding"><strong>${escape(finding.name)}</strong><p class="muted">${escape(finding.file)}:${escape(finding.line)} · ${escape(finding.state)}</p>
    <p>${escape(errors)}${conflict ? ' · Another process occupied the requested port.' : ''}</p>
    <div class="compare">${samples('Detection', finding.outcomes)}${outcomes ? samples(after ? 'Independent rerun' : 'Repair validation', outcomes) : ''}</div>
    ${code}</div>`;
}

function reliabilityCard({ id, time, before, after, isolated }) {
  const { findings = [], total, count, repair, status } = before;
  const fixed = status === 'Completed' && repair?.startsWith('Fixed:');
  const flaky = findings.filter((row) => row.state === 'flaky').length;
  let verdict = status;
  if (isolated && fixed) {
    verdict = 'Awaiting rerun';
    if (after)
      verdict =
        after.status === 'Completed' &&
        after.total === 1 &&
        !after.findings.length
          ? 'Verified'
          : 'Failed';
  }
  const heading = isolated ? 'Port collision demo' : 'NightShift test suite';
  const countLabel =
    Number.isInteger(total) && Number.isInteger(count)
      ? `${total} ${total === 1 ? 'test' : 'tests'} × ${count} runs`
      : 'No completed sample';
  return `<article class="panel reliability-card"><div class="tools"><h2>${heading}</h2>${pill(verdict)}</div>
    <div class="report-body"><time>${date(time)}</time> · <span class="muted">${escape(id)}</span>
    <div class="score"><span>${countLabel}</span><span>${flaky} flaky</span><span>${fixed ? 1 : 0} repaired</span><span>${findings.length - flaky} other issues</span></div>
    ${before.progress ? `<p>${escape(before.progress)}</p>` : ''}
    ${findings.map((row) => findingDetails(row, before, after)).join('')}
    ${repair ? `<p class="repair-note">${escape(repair)}${fixed && !before.change ? ' · Original line not recorded in this older report.' : ''}</p>` : ''}
    ${isolated ? `<p class="muted">${after ? `Follow-up: ${escape(after.status)} · ${escape(after.id)}` : 'No independent follow-up recorded yet.'}</p>` : ''}</div></article>`;
}

function renderReliability(days) {
  const inPeriod = (row) =>
    !days || Date.parse(row.time) >= Date.now() - days * 86400000;
  const projects = live.runs.filter((row) => row.reliability && inPeriod(row));
  const demos = (live.demos ?? []).filter(inPeriod);
  const cards = demos
    .map((row) => reliabilityCard({ ...row, isolated: true }))
    .join('');
  get('reliability').innerHTML =
    `<div class="report-section"><h2>Isolated demonstrations</h2><p class="muted">Real agent reports from temporary projects. Excluded from live counts and notifications.</p></div>
    ${cards || '<p class="empty">No demos in this period. Run node examples/demo-flakes.js or select All history.</p>'}
    <div class="report-section"><h2>Live project</h2><p class="muted">Nightly and on-demand test runs</p></div>
    ${projects.map((row) => reliabilityCard({ id: row.id, time: row.time, before: { ...row.reliability, status: row.status } })).join('') || '<p class="empty">No project samples for this period.</p>'}`;
}

function render() {
  const all = demo ? examples : live.runs;
  const days = Number(get('range').value);
  const rows = all.filter(
    (row) => !days || Date.parse(row.time) >= Date.now() - days * 86400000,
  );
  const agents = [...new Set(all.map((row) => row.agent))];
  const selected = get('agent').value;
  const overview = view === 'Overview';
  get('notice').textContent = demo
    ? 'DEMO · Simulated results. No updates or notifications are sent.'
    : live.warnings.join(' · ');
  get('heading').textContent = overview ? 'Morning briefing' : view;
  get('badge').textContent = rows.filter(unread).length;
  get('demo').textContent = demo ? 'Exit demo' : 'Try demo';
  get('demo').setAttribute('aria-pressed', demo);
  document
    .querySelectorAll('nav button')
    .forEach((button) =>
      button.classList.toggle('active', button.dataset.view === view),
    );
  const reliability = view === 'Test Reliability';
  const reviewing = reviewView();
  if (reviewing && reviewRows) showReviews(reviewRows);
  const repositories = view === 'Repositories';
  get('repositories').hidden = !repositories;
  get('range').hidden = reviewing || repositories;
  get('reviews').hidden = !reviewing;
  get('activity').hidden = document.querySelector('footer').hidden =
    reliability || reviewing || repositories;
  get('reliability').hidden = !reliability;
  if (reliability) renderReliability(days);
  get('brief').hidden = get('metrics').hidden = !overview;
  if (overview) briefing(rows, all);
  get('agents').hidden = view !== 'Agents';
  get('agents').innerHTML = agents
    .map((name, i) => {
      const group = rows.filter((row) => row.agent === name);
      return `<button class="card" data-index="${i}">${pill(group[0]?.status ?? 'Idle')}<h2>${escape(name)}</h2><span>${group.length} runs · ${group[0] ? date(group[0].time) : 'No recent activity'}</span></button>`;
    })
    .join('');
  const filter = get('agent');
  filter.replaceChildren(
    new Option('All agents', ''),
    ...agents.map((name) => new Option(name, name)),
  );
  if (agents.includes(selected)) filter.value = selected;
  const status = get('status');
  visible = rows.filter(
    (row) =>
      (!filter.value || row.agent === filter.value) &&
      (!status.selectedIndex || row.status === status.value),
  );
  if (view === 'Inbox')
    visible.sort((a, b) => Number(unread(b)) - Number(unread(a)));
  get('listTitle').textContent =
    view === 'Inbox' ? 'Notifications' : 'Agent activity';
  get('mark').hidden = view !== 'Inbox';
  get('mark').disabled = !visible.some(unread);
  get('rows').innerHTML =
    visible
      .map(
        (row, i) =>
          `<button class="row ${unread(row) ? 'unread' : ''}" data-index="${i}"><span><strong>${escape(row.agent)}</strong><span class="muted">${escape(row.project)}</span></span><span class="summary">${escape(row.summary)}</span>${pill(row.status)}<time>${date(row.time)}　›</time></button>`,
      )
      .join('') ||
    '<p class="empty">No matching runs. Change the filters or try demo mode.</p>';
}
