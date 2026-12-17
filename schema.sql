
-- SmartReview database schema for Supabase

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reviewers (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(200) NOT NULL,
  content TEXT NOT NULL,
  is_public SMALLINT DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quizzes (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reviewer_id INT NOT NULL REFERENCES reviewers(id) ON DELETE CASCADE,
  title VARCHAR(200) NOT NULL,
  type TEXT DEFAULT 'baseline'
    CHECK (type IN ('baseline', 'remedial')),
  summary TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS questions (
  id SERIAL PRIMARY KEY,
  quiz_id INT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  topic VARCHAR(100) NOT NULL,
  question TEXT NOT NULL,
  choices JSONB NOT NULL,
  answer_idx SMALLINT NOT NULL,
  explanation TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quiz_id INT NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
  score INT NOT NULL,
  total INT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS answers (
  id SERIAL PRIMARY KEY,
  attempt_id INT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id INT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  topic VARCHAR(100) NOT NULL,
  chosen_idx SMALLINT,
  is_correct SMALLINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reviewers_user
  ON reviewers(user_id);

CREATE INDEX IF NOT EXISTS idx_quizzes_reviewer
  ON quizzes(reviewer_id);

CREATE INDEX IF NOT EXISTS idx_questions_quiz
  ON questions(quiz_id);

CREATE INDEX IF NOT EXISTS idx_attempts_user
  ON attempts(user_id);

CREATE INDEX IF NOT EXISTS idx_answers_attempt
  ON answers(attempt_id);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviewers ENABLE ROW LEVEL SECURITY;
ALTER TABLE quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE answers ENABLE ROW LEVEL SECURITY;
