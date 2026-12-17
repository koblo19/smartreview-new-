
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

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required.');
}

if (process.env.NODE_ENV === 'production' &&
    !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET is required.');
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

// ---------- Database ----------
types.setTypeParser(20, v => parseInt(v, 10));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', err => {
  console.error('PostgreSQL error:', err.message);
});

const db = {
  async query(sql, params = []) {
    let i = 0;
    let text = sql.replace(/\?/g, () => `$${++i}`);
    const isInsert = /^\s*insert/i.test(text);

    if (isInsert && !/returning/i.test(text)) {
      text += ' RETURNING id';
    }

    const r = await pool.query(text, params);

    if (isInsert) {
      return [{ insertId: r.rows[0] && r.rows[0].id }];
    }

    if (r.command === 'SELECT') return [r.rows];

    return [{ affectedRows: r.rowCount }];
  }
};

const GROQ_MODEL =
  process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

// ---------- Middleware ----------
app.use(express.json({ limit: '1mb' }));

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
  secret: process.env.SESSION_SECRET ||
    'local-development-only-change-me',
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

// ---------- Database health check ----------
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      status: 'ok',
      database: 'connected'
    });
  } catch (err) {
    console.error(err);
    res.status(503).json({
      status: 'error',
      database: 'disconnected'
    });
  }
});

// ---------- Helpers ----------
const needLogin = (req, res, next) =>
  req.session.uid
    ? next()
    : res.status(401).json({ error: 'Please log in.' });

const wrap = fn => (req, res) =>
  fn(req, res).catch(e => {
    console.error(e);
    res.status(500).json({
      error: 'An unexpected server error occurred.'
    });
  });

// ---------- Authentication ----------
app.post('/api/register', wrap(async (req, res) => {
  const { name, email, password } = req.body;

  if (!name || !email || !password || password.length < 6) {
    return res.status(400).json({
      error: 'Fill all fields. Password needs 6+ characters.'
    });
  }

  const [dup] = await db.query(
    'SELECT id FROM users WHERE email=?',
    [email.toLowerCase()]
  );

  if (dup.length) {
    return res.status(400).json({
      error: 'Email is already registered.'
    });
  }

  const hash = await bcrypt.hash(password, 10);

  const [r] = await db.query(
    'INSERT INTO users(name,email,password_hash) VALUES(?,?,?)',
    [name.trim(), email.toLowerCase(), hash]
  );

  req.session.uid = r.insertId;

  res.json({ id: r.insertId, name });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body;

  const [rows] = await db.query(
    'SELECT * FROM users WHERE email=?',
    [(email || '').toLowerCase()]
  );

  if (!rows.length ||
      !(await bcrypt.compare(password || '', rows[0].password_hash))) {
    return res.status(400).json({
      error: 'Wrong email or password.'
    });
  }

  req.session.uid = rows[0].id;

  res.json({
    id: rows[0].id,
    name: rows[0].name
  });
}));

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', wrap(async (req, res) => {
  if (!req.session.uid) return res.json(null);

  const [r] = await db.query(
    'SELECT id,name,email FROM users WHERE id=?',
    [req.session.uid]
  );

  res.json(r[0] || null);
}));

// ---------- Reviewers ----------
async function extractText(file) {
  const ext = path.extname(file.originalname).toLowerCase();

  if (ext === '.pdf') return (await pdf(file.buffer)).text;

  if (ext === '.docx') {
    return (await mammoth.extractRawText({
      buffer: file.buffer
    })).value;
  }

  if (ext === '.txt') {
    return file.buffer.toString('utf8');
  }

  throw new Error('Only PDF, DOCX, and TXT files are supported.');
}

app.post('/api/reviewers',
  needLogin,
  upload.single('file'),
  wrap(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Choose a file.' });
    }

    const text = (await extractText(req.file))
      .replace(/\u0000/g, '')
      .replace(/\s+\n/g, '\n')
      .trim();

    if (text.length < 200) {
      return res.status(400).json({
        error: 'Not enough readable text.'
      });
    }

    const title = (req.body.title || req.file.originalname)
      .slice(0, 200);

    const [r] = await db.query(
      'INSERT INTO reviewers(user_id,title,content,is_public) VALUES(?,?,?,?)',
      [
        req.session.uid,
        title,
        text,
        req.body.is_public === 'true' ? 1 : 0
      ]
    );

    res.json({ id: r.insertId });
  })
);

app.get('/api/reviewers', needLogin, wrap(async (req, res) => {
  const mine = req.query.scope !== 'public';

  const [rows] = await db.query(
    `SELECT r.id,r.title,r.is_public,r.created_at,
      u.name AS owner,(r.user_id=?) AS is_mine,
      CHAR_LENGTH(r.content) AS chars
     FROM reviewers r
     JOIN users u ON u.id=r.user_id
     WHERE ${mine ? 'r.user_id=?' : 'r.is_public=1'}
     ORDER BY r.id DESC`,
    [req.session.uid, ...(mine ? [req.session.uid] : [])]
  );

  res.json(rows);
}));

app.patch('/api/reviewers/:id/share',
  needLogin,
  wrap(async (req, res) => {
    await db.query(
      'UPDATE reviewers SET is_public=? WHERE id=? AND user_id=?',
      [
        req.body.is_public ? 1 : 0,
        req.params.id,
        req.session.uid
      ]
    );

    res.json({ ok: true });
  })
);

app.delete('/api/reviewers/:id',
  needLogin,
  wrap(async (req, res) => {
    await db.query(
      'DELETE FROM reviewers WHERE id=? AND user_id=?',
      [req.params.id, req.session.uid]
    );

    res.json({ ok: true });
  })
);

async function getReadable(id, uid) {
  const [r] = await db.query(
    'SELECT * FROM reviewers WHERE id=? AND (user_id=? OR is_public=1)',
    [id, uid]
  );

  return r[0];
}

// ---------- AI Generation ----------
const RULES = `You are a strict quiz generator for university students.
Rules:
- Use ONLY facts found in the reviewer text.
- Output valid JSON only.
- Each question must have exactly four choices.
- Each question must have exactly one correct answer.
- Questions must be clear and unambiguous.
- Explanations must be based on the reviewer text.`;

let useEffort =
  (process.env.GROQ_MODEL || '').startsWith('openai/gpt-oss');

async function askAI(userPrompt, nQuestions = 5) {
  let lastErr;

  for (let i = 1; i <= 2; i++) {
    try {
      console.log(`Asking Groq ${GROQ_MODEL} (try ${i}/2)...`);

      const r = await fetch(
        'https://api.groq.com/openai/v1/chat/completions',
        {
          method: 'POST',
          signal: AbortSignal.timeout(90000),
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`
          },
          body: JSON.stringify({
            model: GROQ_MODEL,
            temperature: 0.3,
            ...(useEffort ? { reasoning_effort: 'low' } : {}),
            max_tokens:
              parseInt(process.env.GROQ_MAX_TOKENS) ||
              Math.min(8000, 600 + nQuestions * 220),
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: RULES },
              { role: 'user', content: userPrompt }
            ]
          })
        }
      );

      const d = await r.json();

      if (!r.ok) {
        const e = new Error(d.error?.message || 'Groq error');
        e.status = r.status;
        throw e;
      }

      console.log('Groq replied.');

      return JSON.parse(d.choices[0].message.content);

    } catch (e) {
      lastErr = e;

      console.log('Groq problem:', e.message.slice(0, 200));

      if (useEffort && /reasoning_effort/i.test(e.message)) {
        useEffort = false;
        continue;
      }

      if (!/429|500|503/.test(String(e.status)) &&
          e.name !== 'TimeoutError' &&
          e.name !== 'SyntaxError') {
        throw e;
      }

      await new Promise(x => setTimeout(x, 4000));
    }
  }

  throw new Error(
    'Groq is busy right now. ' +
    (lastErr?.message || '').slice(0, 120)
  );
}

const jc = v => typeof v === 'string' ? JSON.parse(v) : v;

async function saveQuiz(uid, rid, type, data, fallbackTitle) {
  const qs = (data.questions || [])
    .map(q => ({ ...q, answer: Number(q.answer) }))
    .filter(q =>
      q.question &&
      Array.isArray(q.choices) &&
      q.choices.length === 4 &&
      q.answer >= 0 &&
      q.answer <= 3
    );

  if (!qs.length) {
    throw new Error('AI returned no valid questions.');
  }

  const [r] = await db.query(
    'INSERT INTO quizzes(user_id,reviewer_id,title,type,summary) VALUES(?,?,?,?,?)',
    [
      uid,
      rid,
      (data.title || fallbackTitle).slice(0, 200),
      type,
      type === 'remedial' ? data.summary : null
    ]
  );

  for (const q of qs) {
    await db.query(
      'INSERT INTO questions(quiz_id,topic,question,choices,answer_idx,explanation) VALUES(?,?,?,?,?,?)',
      [
        r.insertId,
        String(q.topic || 'General').slice(0, 100),
        q.question,
        JSON.stringify(q.choices),
        q.answer,
        q.explanation || ''
      ]
    );
  }

  return r.insertId;
}

const MAX_CHARS = parseInt(process.env.REVIEWER_CHARS) || 4000;

const clip = t => {
  if (t.length <= MAX_CHARS) return t;

  const n = Math.floor(MAX_CHARS / 3);
  const m = Math.floor(t.length / 2 - n / 2);

  return t.slice(0, n) + '\n...\n' +
    t.slice(m, m + n) + '\n...\n' + t.slice(-n);
};

// ---------- Baseline Quiz ----------
app.post('/api/reviewers/:id/quiz',
  needLogin,
  wrap(async (req, res) => {
    const rv = await getReadable(req.params.id, req.session.uid);

    if (!rv) {
      return res.status(404).json({ error: 'Reviewer not found.' });
    }

    const n = Math.min(Math.max(parseInt(req.body.count) || 10, 5), 20);

    const data = await askAI(
      `Create a baseline quiz of ${n} multiple-choice questions covering the whole reviewer.\n\nREVIEWER TEXT:\n${clip(rv.content)}`,
      n
    );

    res.json({
      quiz_id: await saveQuiz(
        req.session.uid,
        rv.id,
        'baseline',
        data,
        rv.title + ' Quiz'
      )
    });
  })
);

// ---------- Remedial Quiz ----------
app.post('/api/reviewers/:id/remedial',
  needLogin,
  wrap(async (req, res) => {
    const rv = await getReadable(req.params.id, req.session.uid);

    if (!rv) {
      return res.status(404).json({ error: 'Reviewer not found.' });
    }

    const [weak] = await db.query(
      `SELECT an.topic,
        SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END) AS wrong,
        COUNT(*) AS total
       FROM answers an
       JOIN attempts att ON att.id=an.attempt_id
       JOIN quizzes q ON q.id=att.quiz_id
       WHERE att.user_id=? AND q.reviewer_id=?
       GROUP BY an.topic
       HAVING SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END)>0
       ORDER BY SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END)::float/COUNT(*) DESC,
       SUM(CASE WHEN an.is_correct=0 THEN 1 ELSE 0 END) DESC
       LIMIT 4`,
      [req.session.uid, rv.id]
    );

    if (!weak.length) {
      return res.status(400).json({
        error: 'No weak areas yet. Take a quiz first.'
      });
    }

    const list = weak
      .map(w => `${w.topic} (${w.wrong}/${w.total} wrong)`)
      .join('; ');

    const data = await askAI(
      `The student is weak in these topics: ${list}.
Create 5 multiple-choice questions focused ONLY on these topics.
Use the exact topic labels given.

REVIEWER TEXT:
${clip(rv.content)}`
    );

    res.json({
      quiz_id: await saveQuiz(
        req.session.uid,
        rv.id,
        'remedial',
        data,
        rv.title + ' Weak-Area Quiz'
      )
    });
  })
);

// ---------- Quiz Taking ----------
app.get('/api/quizzes/:id',
  needLogin,
  wrap(async (req, res) => {
    const [q] = await db.query(
      'SELECT id,title,type,summary FROM quizzes WHERE id=? AND user_id=?',
      [req.params.id, req.session.uid]
    );

    if (!q.length) {
      return res.status(404).json({ error: 'Quiz not found.' });
    }

    const [qs] = await db.query(
      'SELECT id,topic,question,choices FROM questions WHERE quiz_id=? ORDER BY id',
      [req.params.id]
    );

    res.json({
      ...q[0],
      questions: qs.map(x => ({
        ...x,
        choices: jc(x.choices)
      }))
    });
  })
);

app.post('/api/quizzes/:id/submit',
  needLogin,
  wrap(async (req, res) => {
    const [q] = await db.query(
      'SELECT id FROM quizzes WHERE id=? AND user_id=?',
      [req.params.id, req.session.uid]
    );

    if (!q.length) {
      return res.status(404).json({ error: 'Quiz not found.' });
    }

    const [qs] = await db.query(
      'SELECT * FROM questions WHERE quiz_id=? ORDER BY id',
      [req.params.id]
    );

    const given = req.body.answers || {};

    const results = qs.map(x => {
      const chosen =
        given[x.id] === undefined || given[x.id] === null
          ? null
          : Number(given[x.id]);

      return {
        id: x.id,
        topic: x.topic,
        question: x.question,
        choices: jc(x.choices),
        chosen,
        correct: x.answer_idx,
        is_correct: chosen === x.answer_idx,
        explanation: x.explanation
      };
    });

    const score = results.filter(r => r.is_correct).length;

    const [a] = await db.query(
      'INSERT INTO attempts(user_id,quiz_id,score,total) VALUES(?,?,?,?)',
      [req.session.uid, req.params.id, score, qs.length]
    );

    for (const r of results) {
      await db.query(
        'INSERT INTO answers(attempt_id,question_id,topic,chosen_idx,is_correct) VALUES(?,?,?,?,?)',
        [
          a.insertId,
          r.id,
          r.topic,
          r.chosen,
          r.is_correct ? 1 : 0
        ]
      );
    }

    const [rid] = await db.query(
      'SELECT reviewer_id FROM quizzes WHERE id=?',
      [req.params.id]
    );

    res.json({
      score,
      total: qs.length,
      reviewer_id: rid[0].reviewer_id,
      results
    });
  })
);

// ---------- Progress ----------
app.get('/api/stats',
  needLogin,
  wrap(async (req, res) => {
    const [topics] = await db.query(
      `SELECT an.topic,
        SUM(an.is_correct) AS correct,
        COUNT(*) AS total
       FROM answers an
       JOIN attempts att ON att.id=an.attempt_id
       WHERE att.user_id=?
       GROUP BY an.topic
       ORDER BY SUM(an.is_correct)::float/COUNT(*) ASC`,
      [req.session.uid]
    );

    const [history] = await db.query(
      `SELECT att.id,att.score,att.total,att.created_at,
        q.title,q.type,q.reviewer_id
       FROM attempts att
       JOIN quizzes q ON q.id=att.quiz_id
       WHERE att.user_id=?
       ORDER BY att.id DESC
       LIMIT 15`,
      [req.session.uid]
    );

    res.json({
      topics,
      history: history.reverse()
    });
  })
);

// ---------- Start Server ----------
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
