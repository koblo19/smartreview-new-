require('dotenv').config();
const express = require('express');
const session = require('express-session');
const { Pool, types } = require('pg');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const pdf = require('pdf-parse');
const mammoth = require('mammoth');
const path = require('path');
const PgSession = require('connect-pg-simple')(session);

const app = express();

// Fail early on missing deployment configuration instead of silently using
// an insecure development session secret or an undefined database URL.
if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required. Add your Supabase PostgreSQL connection string to Render Environment Variables.');
}
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET is required in production. Add a strong random secret to Render Environment Variables.');
}

// Clean up and check the database link before using it.
const DB_URL = (process.env.DATABASE_URL || '').trim().replace(/^["']|["']$/g, '');
if (!/^postgres(ql)?:\/\//i.test(DB_URL))
  throw new Error('DATABASE_URL must start with postgresql:// (paste only the link, no quotes, no "DATABASE_URL=").');
try { const u = new URL(DB_URL); console.log(`Database host: ${u.hostname}:${u.port || 5432}`); }
catch { throw new Error('DATABASE_URL is not a valid link. Check for spaces or special characters in the password.'); }

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ---------- Database (Supabase / PostgreSQL) ----------
types.setTypeParser(20, v => parseInt(v, 10)); // COUNT/SUM come back as numbers, not strings
const pool = new Pool({
  connectionString: DB_URL,
  // Supabase pooler connections commonly require SSL.
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', err => {
  console.error('Unexpected idle PostgreSQL client error:', err.message);
});
// Small wrapper so the rest of the code can keep using "?" placeholders and [rows] results.
const db = {
  async query(sql, params = []) {
    let i = 0;
    let text = sql.replace(/\?/g, () => `$${++i}`);
    const isInsert = /^\s*insert/i.test(text);
    if (isInsert && !/returning/i.test(text)) text += ' RETURNING id';
    const r = await pool.query(text, params);
    if (isInsert) return [{ insertId: r.rows[0] && r.rows[0].id }];
    if (r.command === 'SELECT') return [r.rows];
    return [{ affectedRows: r.rowCount }];
  }
};

const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

app.use(express.json({ limit: '1mb' }));

// Render terminates HTTPS at its proxy. Trust the proxy so secure cookies work.
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(session({
  store: new PgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: true
  }),
  name: 'smartreview.sid',
  secret: process.env.SESSION_SECRET || 'local-development-only-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 864e5,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  }
}));
app.use(express.static(path.join(__dirname, 'public')));

// Render health check and a simple way to verify Supabase connectivity.
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (err) {
    console.error('Database health check failed:', err.message);
    res.status(503).json({ status: 'error', database: 'disconnected' });
  }
});

const needLogin = (req, res, next) => req.session.uid ? next() : res.status(401).json({ error: 'Please log in.' });
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e);
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

// ---------- Auth ----------
app.post('/api/register', wrap(async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password || password.length < 6)
    return res.status(400).json({ error: 'Fill all fields. Password needs 6+ characters.' });
  const [dup] = await db.query('SELECT id FROM users WHERE email=?', [email.toLowerCase()]);
  if (dup.length) return res.status(400).json({ error: 'Email is already registered.' });
  const hash = await bcrypt.hash(password, 10);
  const [r] = await db.query('INSERT INTO users(name,email,password_hash) VALUES(?,?,?)', [name.trim(), email.toLowerCase(), hash]);
  req.session.uid = r.insertId;
  res.json({ id: r.insertId, name });
}));
app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  const [rows] = await db.query('SELECT * FROM users WHERE email=?', [(email || '').toLowerCase()]);
  if (!rows.length || !(await bcrypt.compare(password || '', rows[0].password_hash)))
    return res.status(400).json({ error: 'Wrong email or password.' });
  req.session.uid = rows[0].id;
  res.json({ id: rows[0].id, name: rows[0].name });
}));
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', wrap(async (req, res) => {
  if (!req.session.uid) return res.json(null);
  const [r] = await db.query('SELECT id,name,email FROM users WHERE id=?', [req.session.uid]);
  res.json(r[0] || null);
}));

// ---------- Reviewers (upload + peer sharing) ----------
async function extractText(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === '.pdf') return (await pdf(file.buffer)).text;
  if (ext === '.docx') return (await mammoth.extractRawText({ buffer: file.buffer })).value;
  if (ext === '.txt') return file.buffer.toString('utf8');
  throw new Error('Only PDF, DOCX, and TXT files are supported.');
}
app.post('/api/reviewers', needLogin, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a file.' });
  // Postgres text cannot store NUL bytes, so strip them
  const text = (await extractText(req.file)).replace(/\u0000/g, '').replace(/\s+\n/g, '\n').trim();
  if (text.length < 200)
    return res.status(400).json({ error: 'Not enough readable text. Scanned images and handwritten notes are not supported.' });
  const title = (req.body.title || req.file.originalname).slice(0, 200);
  const [r] = await db.query('INSERT INTO reviewers(user_id,title,content,is_public) VALUES(?,?,?,?)',
    [req.session.uid, title, text, req.body.is_public === 'true' ? 1 : 0]);
  res.json({ id: r.insertId });
}));
app.get('/api/reviewers', needLogin, wrap(async (req, res) => {
  const mine = req.query.scope !== 'public';
  const [rows] = await db.query(
    `SELECT r.id,r.title,r.is_public,r.created_at,u.name AS owner,(r.user_id=?) AS is_mine,CHAR_LENGTH(r.content) AS chars
     FROM reviewers r JOIN users u ON u.id=r.user_id
     WHERE ${mine ? 'r.user_id=?' : 'r.is_public=1'} ORDER BY r.id DESC`, [req.session.uid, ...(mine ? [req.session.uid] : [])]);
  res.json(rows);
}));
app.patch('/api/reviewers/:id/share', needLogin, wrap(async (req, res) => {
  await db.query('UPDATE reviewers SET is_public=? WHERE id=? AND user_id=?', [req.body.is_public ? 1 : 0, req.params.id, req.session.uid]);
  res.json({ ok: true });
}));
app.delete('/api/reviewers/:id', needLogin, wrap(async (req, res) => {
  await db.query('DELETE FROM reviewers WHERE id=? AND user_id=?', [req.params.id, req.session.uid]);
  res.json({ ok: true });
}));
async function getReadable(id, uid) {
  const [r] = await db.query('SELECT * FROM reviewers WHERE id=? AND (user_id=? OR is_public=1)', [id, uid]);
  return r[0];
}

// ---------- AI generation ----------
const RULES = `You are a strict quiz generator for university students.
Rules:
- Use ONLY facts found in the reviewer text. Never invent or add outside facts.
- Output valid JSON only: {"title":string,"summary":string,"questions":[{"topic":string,"question":string,"choices":[string,string,string,string],"answer":0,"explanation":string}]}
- "topic" is a short label (1-4 words). Reuse the exact same label for related questions.
- Each question has exactly 4 choices and exactly one correct choice. "answer" is its index (0-3). Spread correct answers across positions.
- Questions must be clear, unambiguous, and different from each other.
- "explanation" is one short sentence based on the text.`;

let useEffort = (process.env.GROQ_MODEL || '').startsWith('openai/gpt-oss');
async function askAI(userPrompt, nQuestions = 5) {
  let lastErr;
  for (let i = 1; i <= 2; i++) {
    try {
      console.log(`Asking Groq ${GROQ_MODEL} (try ${i}/2)...`);
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(90000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({
          model: GROQ_MODEL, temperature: 0.3, ...(useEffort ? { reasoning_effort: 'low' } : {}), max_tokens: parseInt(process.env.GROQ_MAX_TOKENS) || Math.min(8000, 600 + nQuestions * 220), response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: RULES }, { role: 'user', content: userPrompt }]
        })
      });
      const d = await r.json();
      if (!r.ok) { const e = new Error(d.error?.message || 'Groq error'); e.status = r.status; throw e; }
      console.log('Groq replied.');
      return JSON.parse(d.choices[0].message.content);
    } catch (e) {
      lastErr = e;
      console.log('Groq problem:', e.message.slice(0, 200));
      if (useEffort && /reasoning_effort/i.test(e.message)) { useEffort = false; continue; }
      if (/Failed to validate JSON|json_validate_failed/i.test(e.message))
        throw new Error('The AI answer was cut off. Try again, or raise GROQ_MAX_TOKENS in .env (and lower REVIEWER_CHARS to stay under the token limit).');
      if (/tokens per minute|TPM|too large/i.test(e.message))
        throw new Error('Groq token limit reached for this model. Wait 1 minute, use fewer questions, or pick a model with a higher limit in .env.');
      if (/per day|daily|TPD|RPD/i.test(e.message))
        throw new Error('Daily Groq limit reached. Try again later or use a different model/key in .env.');
      const retryable = e.status === 429 || e.status === 500 || e.status === 503 || e.name === 'TimeoutError' || e.name === 'SyntaxError';
      if (!retryable) throw e;
      await new Promise(x => setTimeout(x, 4000));
    }
  }
  throw new Error('Groq is busy right now. Wait a minute and try again. (' + (lastErr?.message || '').slice(0, 120) + ')');
}
const jc = v => typeof v === 'string' ? JSON.parse(v) : v;
async function saveQuiz(uid, rid, type, data, fallbackTitle) {
  const qs = (data.questions || []).map(q => ({ ...q, answer: Number(q.answer) })).filter(q => q.question && Array.isArray(q.choices) && q.choices.length === 4 && q.answer >= 0 && q.answer <= 3);
  if (!qs.length) throw new Error('AI returned no valid questions. Try again.');
  const [r] = await db.query('INSERT INTO quizzes(user_id,reviewer_id,title,type,summary) VALUES(?,?,?,?,?)',
    [uid, rid, (data.title || fallbackTitle).slice(0, 200), type, type === 'remedial' ? data.summary : null]);
  for (const q of qs)
    await db.query('INSERT INTO questions(quiz_id,topic,question,choices,answer_idx,explanation) VALUES(?,?,?,?,?,?)',
      [r.insertId, String(q.topic || 'General').slice(0, 100), q.question, JSON.stringify(q.choices), q.answer, q.explanation || '']);
  return r.insertId;
}
const MAX_CHARS = parseInt(process.env.REVIEWER_CHARS) || 4000;
const clip = t => {            // take start, middle and end so the whole reviewer is covered
  if (t.length <= MAX_CHARS) return t;
  const n = Math.floor(MAX_CHARS / 3), m = Math.floor(t.length / 2 - n / 2);
  return t.slice(0, n) + '\n...\n' + t.slice(m, m + n) + '\n...\n' + t.slice(-n);
};

app.post('/api/reviewers/:id/quiz', needLogin, wrap(async (req, res) => {
  const rv = await getReadable(req.params.id, req.session.uid);
  if (!rv) return res.status(404).json({ error: 'Reviewer not found.' });
  const n = Math.min(Math.max(parseInt(req.body.count) || 10, 5), 20);
  const data = await askAI(`Create a baseline quiz of ${n} multiple-choice questions covering the whole reviewer.\n\nREVIEWER TEXT:\n${clip(rv.content)}`, n);
  res.json({ quiz_id: await saveQuiz(req.session.uid, rv.id, 'baseline', data, rv.title + ' Quiz') });
}));

// ---------- Adaptive remediation ----------
app.post('/api/reviewers/:id/remedial', needLogin, wrap(async (req, res) => {
  const rv = await getReadable(req.params.id, req.session.uid);
  if (!rv) return res.status(404).json({ error: 'Reviewer not found.' });
  const [weak] = await db.query(
    `SELECT an.topic, SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END) AS wrong, COUNT(*) AS total
     FROM answers an JOIN attempts att ON att.id=an.attempt_id JOIN quizzes q ON q.id=att.quiz_id
     WHERE att.user_id=? AND q.reviewer_id=? GROUP BY an.topic
     HAVING SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END)>0
     ORDER BY SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END)::float/COUNT(*) DESC,
              SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END) DESC LIMIT 4`, [req.session.uid, rv.id]);
  if (!weak.length) return res.status(400).json({ error: 'No weak areas yet. Take a quiz on this reviewer and miss a few first.' });
  const list = weak.map(w => `${w.topic} (${w.wrong}/${w.total} wrong)`).join('; ');
  const data = await askAI(`The student is weak in these topics: ${list}.
In "summary", write 2-3 plain sentences describing the student's blind spots and what to review.
Create 5 multiple-choice questions focused ONLY on these topics. Use the exact topic labels given.\n\nREVIEWER TEXT:\n${clip(rv.content)}`);
  res.json({ quiz_id: await saveQuiz(req.session.uid, rv.id, 'remedial', data, rv.title + ' Weak-Area Quiz') });
}));

// ---------- Quiz taking ----------
app.get('/api/quizzes/:id', needLogin, wrap(async (req, res) => {
  const [q] = await db.query('SELECT id,title,type,summary FROM quizzes WHERE id=? AND user_id=?', [req.params.id, req.session.uid]);
  if (!q.length) return res.status(404).json({ error: 'Quiz not found.' });
  const [qs] = await db.query('SELECT id,topic,question,choices FROM questions WHERE quiz_id=? ORDER BY id', [req.params.id]);
  res.json({ ...q[0], questions: qs.map(x => ({ ...x, choices: jc(x.choices) })) });
}));
app.post('/api/quizzes/:id/submit', needLogin, wrap(async (req, res) => {
  const [q] = await db.query('SELECT id FROM quizzes WHERE id=? AND user_id=?', [req.params.id, req.session.uid]);
  if (!q.length) return res.status(404).json({ error: 'Quiz not found.' });
  const [qs] = await db.query('SELECT * FROM questions WHERE quiz_id=? ORDER BY id', [req.params.id]);
  const given = req.body.answers || {};
  const results = qs.map(x => {
    const chosen = given[x.id] === undefined || given[x.id] === null ? null : Number(given[x.id]);
    return { id: x.id, topic: x.topic, question: x.question, choices: jc(x.choices), chosen, correct: x.answer_idx, is_correct: chosen === x.answer_idx, explanation: x.explanation };
  });
  const score = results.filter(r => r.is_correct).length;
  const [a] = await db.query('INSERT INTO attempts(user_id,quiz_id,score,total) VALUES(?,?,?,?)', [req.session.uid, req.params.id, score, qs.length]);
  for (const r of results)
    await db.query('INSERT INTO answers(attempt_id,question_id,topic,chosen_idx,is_correct) VALUES(?,?,?,?,?)', [a.insertId, r.id, r.topic, r.chosen, r.is_correct ? 1 : 0]);
  const [rid] = await db.query('SELECT reviewer_id FROM quizzes WHERE id=?', [req.params.id]);
  res.json({ score, total: qs.length, reviewer_id: rid[0].reviewer_id, results });
}));

// ---------- Progress ----------
app.get('/api/stats', needLogin, wrap(async (req, res) => {
  const [topics] = await db.query(
    `SELECT an.topic, SUM(an.is_correct) AS correct, COUNT(*) AS total
     FROM answers an JOIN attempts att ON att.id=an.attempt_id WHERE att.user_id=?
     GROUP BY an.topic ORDER BY SUM(an.is_correct)::float/COUNT(*) ASC`, [req.session.uid]);
  const [history] = await db.query(
    `SELECT att.id,att.score,att.total,att.created_at,q.title,q.type,q.reviewer_id
     FROM attempts att JOIN quizzes q ON q.id=att.quiz_id WHERE att.user_id=? ORDER BY att.id DESC LIMIT 15`, [req.session.uid]);
  res.json({ topics, history: history.reverse() });
}));

const PORT = process.env.PORT || 3000;
const httpServer = app.listen(PORT, () => {
  console.log(`SmartReview running on port ${PORT}`);
});

async function shutdown(signal) {
  console.log(`${signal} received. Closing server...`);
  httpServer.close(async () => {
    try {
      await pool.end();
      process.exit(0);
    } catch (err) {
      console.error('Error closing database pool:', err.message);
      process.exit(1);
    }
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
