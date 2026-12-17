-- SmartReview schema for Supabase (PostgreSQL)
-- Run this in Supabase: SQL Editor -> New query -> paste -> Run

create table if not exists users (
  id serial primary key,
  name varchar(100) not null,
  email varchar(150) not null unique,
  password_hash varchar(255) not null,
  created_at timestamptz default now()
);

create table if not exists reviewers (
  id serial primary key,
  user_id int not null references users(id) on delete cascade,
  title varchar(200) not null,
  content text not null,
  is_public smallint default 0,
  created_at timestamptz default now()
);

create table if not exists quizzes (
  id serial primary key,
  user_id int not null references users(id) on delete cascade,
  reviewer_id int not null references reviewers(id) on delete cascade,
  title varchar(200) not null,
  type text default 'baseline' check (type in ('baseline','remedial')),
  summary text,
  created_at timestamptz default now()
);

create table if not exists questions (
  id serial primary key,
  quiz_id int not null references quizzes(id) on delete cascade,
  topic varchar(100) not null,
  question text not null,
  choices jsonb not null,
  answer_idx smallint not null,
  explanation text
);

create table if not exists attempts (
  id serial primary key,
  user_id int not null references users(id) on delete cascade,
  quiz_id int not null references quizzes(id) on delete cascade,
  score int not null,
  total int not null,
  created_at timestamptz default now()
);

create table if not exists answers (
  id serial primary key,
  attempt_id int not null references attempts(id) on delete cascade,
  question_id int not null references questions(id) on delete cascade,
  topic varchar(100) not null,
  chosen_idx smallint,
  is_correct smallint not null
);

create index if not exists idx_reviewers_user on reviewers(user_id);
create index if not exists idx_quizzes_reviewer on quizzes(reviewer_id);
create index if not exists idx_questions_quiz on questions(quiz_id);
create index if not exists idx_attempts_user on attempts(user_id);
create index if not exists idx_answers_attempt on answers(attempt_id);

-- Security: block Supabase's public Data API from reading these tables.
-- Your Node server connects directly as the database owner, so it is not affected.
alter table users enable row level security;
alter table reviewers enable row level security;
alter table quizzes enable row level security;
alter table questions enable row level security;
alter table attempts enable row level security;
alter table answers enable row level security;
