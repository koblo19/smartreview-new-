const $ = s => document.querySelector(s), app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null;

async function api(url, opt = {}) {
  const isForm = opt.body instanceof FormData;
  const r = await fetch(url, isForm ? opt : { headers: { 'Content-Type': 'application/json' }, ...opt, body: opt.body ? JSON.stringify(opt.body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong.');
  return d;
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 3500); }
async function busy(btn, label, fn) {
  const old = btn.textContent; btn.disabled = true; let sec = 0;
  const timer = setInterval(() => { sec++; btn.textContent = `${label} ${sec}s`; }, 1000);
  btn.textContent = label;
  try { await fn(); } catch (e) { toast(e.message); } finally { clearInterval(timer); btn.disabled = false; btn.textContent = old; }
}
const head = (badge, title, sub = '') => `<div class="head"><span class="badge">${badge}</span><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>`;

function header(active, theme = 'light') {
  document.body.className = theme;
  window.scrollTo(0, 0);
  $('#top').innerHTML = `<span class="brand">Smart<b>Review</b></span>` + (me ? `<nav>
    <button data-v="dash" class="lnk ${active === 'dash' ? 'on' : ''}">Progress</button>
    <button data-v="lib" class="lnk ${active === 'lib' ? 'on' : ''}">Reviewers</button>
    <button data-v="out" class="btn yellow">Log out</button></nav>` : '');
  $('#top').querySelectorAll('[data-v]').forEach(b => b.onclick = async () => {
    if (b.dataset.v === 'out') { await api('/api/logout', { method: 'POST' }); me = null; return authView(); }
    b.dataset.v === 'dash' ? dashView() : libView();
  });
}

/* ---------- Login / Register ---------- */
function authView(mode = 'login') {
  header('', 'blue');
  const reg = mode === 'register';
  app.innerHTML = head('AI Study App · CvSU Imus', 'Study smarter, <span class="y">not harder.</span>',
    'Upload your reviewer. Get a quiz. Let SmartReview find your weak spots.') + `
    <div class="card auth"><h2>${reg ? 'Create your account' : 'Welcome back'}</h2>
    <form id="f">
      ${reg ? '<label>Full name</label><input name="name" required>' : ''}
      <label>Email</label><input name="email" type="email" required>
      <label>Password</label><input name="password" type="password" minlength="6" required>
      <div class="err" id="err"></div>
      <div class="row"><button class="btn yellow" type="submit">${reg ? 'Create account' : 'Log in'}</button>
      <button class="btn ghost" type="button" id="sw">${reg ? 'I have an account' : 'Create account'}</button></div>
    </form></div>`;
  $('#sw').onclick = () => authView(reg ? 'login' : 'register');
  $('#f').onsubmit = async e => {
    e.preventDefault();
    try {
      await api(reg ? '/api/register' : '/api/login', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      me = await api('/api/me'); dashView();
    } catch (err) { $('#err').textContent = err.message; }
  };
}

/* ---------- Progress ---------- */
async function dashView() {
  header('dash');
  const { topics, history } = await api('/api/stats');
  const pct = t => Math.round(t.correct / t.total * 100);
  const cls = p => p < 50 ? 'weak' : p < 75 ? 'mid' : '';
  const sc = history.reduce((a, h) => a + h.score, 0), tt = history.reduce((a, h) => a + h.total, 0);
  app.innerHTML = head('Your progress', `Hi, ${esc(me.name.split(' ')[0])}!`, 'Track your mastery across every quiz.') + `
  <div class="stats">
    <div class="stat"><b>${history.length}</b><span>Attempts</span></div>
    <div class="stat"><b class="g">${tt ? Math.round(sc / tt * 100) + '%' : '–'}</b><span>Average score</span></div>
    <div class="stat"><b>${topics.length}</b><span>Topics tracked</span></div></div>
  <div class="card"><h2>Score per attempt</h2>${history.length ? `
    <div class="spark">${history.map(h => `<span title="${esc(h.title)}: ${h.score}/${h.total}" style="height:${Math.max(6, h.score / h.total * 100)}%"></span>`).join('')}</div>
    <p class="muted">Oldest to newest. Hover a bar for details.</p>` : '<p class="muted">No attempts yet. Upload a reviewer and take your first quiz.</p>'}</div>
  <div class="card"><h2>Topic mastery</h2>${topics.length ? topics.map(t => { const p = pct(t); return `
    <div class="item"><div class="grow"><b>${esc(t.topic)}</b> <span class="muted">${t.correct}/${t.total} correct</span>
    <div class="bar"><i class="${cls(p)}" style="width:${p}%"></i></div></div><b>${p}%</b></div>`; }).join('') : '<p class="muted">Topic results show up after your first quiz.</p>'}</div>
  <div class="card"><h2>Recent attempts</h2>${history.slice().reverse().map(h => `
    <div class="item"><div><b>${esc(h.title)}</b><span class="tag ${h.type === 'remedial' ? 'y' : ''}">${h.type === 'remedial' ? 'weak-area' : 'baseline'}</span><br>
    <span class="muted">${new Date(h.created_at).toLocaleString()}</span></div><b>${h.score}/${h.total}</b></div>`).join('') || '<p class="muted">Nothing yet.</p>'}</div>`;
}

/* ---------- Reviewers ---------- */
async function libView(scope = 'mine') {
  header('lib');
  const list = await api('/api/reviewers?scope=' + scope);
  app.innerHTML = head('Your library', 'Turn any reviewer into a <span class="y" style="color:#d19a00">quiz.</span>', 'PDF, DOCX, or TXT with readable text.') + `
  <div class="card"><h2>Upload a reviewer</h2>
    <form id="up"><label>Title (optional)</label><input name="title">
    <label>File</label><input type="file" name="file" accept=".pdf,.docx,.txt" required>
    <label class="inline"><input type="checkbox" id="pub"> Share with other CvSU Imus students</label>
    <button class="btn" type="submit">Upload</button></form></div>
  <div class="chips"><button class="chip ${scope === 'mine' ? 'on' : ''}" id="t1">My reviewers</button>
  <button class="chip ${scope === 'public' ? 'on' : ''}" id="t2">Shared by peers</button></div>
  <div class="card">${list.length ? list.map(r => `
    <div class="item"><div class="grow"><b>${esc(r.title)}</b>${r.is_public ? '<span class="tag">shared</span>' : ''}<br>
    <span class="muted">by ${esc(r.owner)} · ${r.chars.toLocaleString()} characters</span></div>
    <div class="row">
      <select data-n="${r.id}"><option selected>5</option><option>10</option><option>15</option><option>20</option></select>
      <button class="btn" data-gen="${r.id}">Make quiz</button>
      <button class="btn ghost" data-rem="${r.id}">Weak-area quiz</button>
      ${r.is_mine ? `<button class="btn ghost" data-share="${r.id}" data-pub="${r.is_public}">${r.is_public ? 'Unshare' : 'Share'}</button>
      <button class="btn danger" data-del="${r.id}">Delete</button>` : ''}
    </div></div>`).join('') : `<p class="muted">${scope === 'mine' ? 'No reviewers yet. Upload one above.' : 'No shared reviewers yet.'}</p>`}</div>`;
  $('#t1').onclick = () => libView('mine'); $('#t2').onclick = () => libView('public');
  $('#up').onsubmit = e => { e.preventDefault(); const fd = new FormData(e.target); fd.set('is_public', $('#pub').checked);
    busy(e.target.querySelector('button'), 'Uploading…', async () => { await api('/api/reviewers', { method: 'POST', body: fd }); toast('Uploaded.'); libView('mine'); }); };
  app.querySelectorAll('[data-gen]').forEach(b => b.onclick = () => {
    const n = app.querySelector(`[data-n="${b.dataset.gen}"]`).value;
    generating('Making your quiz', () => api(`/api/reviewers/${b.dataset.gen}/quiz`, { method: 'POST', body: { count: n } }), () => libView(scope)); });
  app.querySelectorAll('[data-rem]').forEach(b => b.onclick = () =>
    generating('Weak-area quiz', () => api(`/api/reviewers/${b.dataset.rem}/remedial`, { method: 'POST' }), () => libView(scope)));
  app.querySelectorAll('[data-share]').forEach(b => b.onclick = async () => {
    await api(`/api/reviewers/${b.dataset.share}/share`, { method: 'PATCH', body: { is_public: b.dataset.pub !== '1' } }); libView(scope); });
  app.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (confirm('Delete this reviewer and its quizzes?')) { await api('/api/reviewers/' + b.dataset.del, { method: 'DELETE' }); libView(scope); } });
}

/* ---------- Generating page ---------- */
async function generating(title, run, back) {
  header('lib', 'dark');
  const msgs = ['Reading your reviewer…', 'Finding the key topics…', 'Writing your questions…', 'Almost done…'];
  app.innerHTML = `<div class="gen"><div class="spin"></div><span class="badge">${esc(title)}</span>
    <h1 id="gmsg">${msgs[0]}</h1><p class="muted">This usually takes 10–60 seconds. Please stay on this page.</p>
    <div class="load"><i></i></div><p class="muted" id="gtime">0s</p></div>`;
  let s = 0;
  const t = setInterval(() => { s++; $('#gtime').textContent = s + 's'; $('#gmsg').textContent = msgs[Math.min(3, Math.floor(s / 8))]; }, 1000);
  try {
    const r = await run();
    clearInterval(t);
    await quizView(r.quiz_id);
  } catch (e) {
    clearInterval(t);
    app.innerHTML = `<div class="gen"><span class="badge">Something went wrong</span><h1>Could not make the quiz</h1>
      <p class="muted">${esc(e.message)}</p>
      <div class="row" style="justify-content:center"><button class="btn yellow" id="retry">Try again</button><button class="btn ghost" id="back">Back</button></div></div>`;
    $('#retry').onclick = () => generating(title, run, back);
    $('#back').onclick = back;
  }
}

/* ---------- Quiz (dark) ---------- */
async function quizView(id) {
  header('lib', 'dark');
  const q = await api('/api/quizzes/' + id);
  app.innerHTML = head(q.type === 'remedial' ? 'Weak-area quiz' : 'Quiz time', esc(q.title)) +
  (q.summary ? `<div class="note"><b class="y">Your blind spots</b><p style="margin:.3rem 0 0">${esc(q.summary)}</p></div>` : '') +
  `<form id="qz">${q.questions.map((x, i) => `
    <div class="q"><div class="num">${i + 1}</div><div class="q-body"><div class="topic">${esc(x.topic)}</div><b>${esc(x.question)}</b>
    ${x.choices.map((c, j) => `<label class="choice"><input type="radio" name="${x.id}" value="${j}"> <span>${esc(c)}</span></label>`).join('')}</div></div>`).join('')}
    <button class="btn yellow" type="submit">Submit answers</button></form>`;
  $('#qz').onsubmit = e => { e.preventDefault();
    const answers = {}; new FormData(e.target).forEach((v, k) => answers[k] = Number(v));
    busy(e.target.querySelector('button'), 'Checking…', async () => resultView(await api(`/api/quizzes/${id}/submit`, { method: 'POST', body: { answers } }))); };
}

/* ---------- Results (dark) ---------- */
function resultView(r) {
  header('lib', 'dark');
  const wrong = r.results.filter(x => !x.is_correct);
  const topics = [...new Set(wrong.map(x => x.topic))];
  app.innerHTML = `<div class="head"><span class="badge">Your result</span><div class="score">${r.score}/${r.total}</div>
    <p>${wrong.length ? `Review these topics: <b class="y">${topics.map(esc).join(', ')}</b>` : 'Perfect score. Nothing to review.'}</p>
    <div class="row" style="justify-content:center;margin-top:1.2rem"><button class="btn yellow" id="rem" ${wrong.length ? '' : 'disabled'}>Make weak-area quiz</button>
    <button class="btn ghost" id="lib">Reviewers</button><button class="btn ghost" id="dash">Progress</button></div></div>
  ${r.results.map((x, i) => `
    <div class="q"><div class="num">${i + 1}</div><div class="q-body"><div class="topic">${esc(x.topic)}</div><b>${esc(x.question)}</b>
    ${x.choices.map((c, j) => `<div class="choice ${j === x.correct ? 'right' : j === x.chosen ? 'wrong' : ''}">${esc(c)}</div>`).join('')}
    ${x.chosen === null ? '<p class="muted">Not answered.</p>' : ''}<p class="muted">${esc(x.explanation)}</p></div></div>`).join('')}`;
  $('#lib').onclick = () => libView(); $('#dash').onclick = dashView;
  $('#rem').onclick = () => generating('Weak-area quiz', () => api(`/api/reviewers/${r.reviewer_id}/remedial`, { method: 'POST' }), () => resultView(r));
}

(async () => { me = await api('/api/me').catch(() => null); me ? dashView() : authView(); })();
