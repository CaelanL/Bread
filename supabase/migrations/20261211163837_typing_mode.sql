-- Typed practice sessions (docs/features/typing.md). Additive: old clients never send the new columns,
-- so their rows read as voice and pass every check.

alter table public.session_attempts
  add column if not exists mode text
    check (mode is null or mode in ('voice', 'typing')),
  add column if not exists typing_duration_ms integer
    check (typing_duration_ms is null or typing_duration_ms >= 0);

-- At most 5 s per word: a catch-all for a timing bug. The app clamps to exactly this.
alter table public.session_attempts
  add constraint session_attempts_typing_ceiling
    check (typing_duration_ms is null or (word_count is not null and typing_duration_ms <= word_count::bigint * 5000));

-- The mode a verse was last studied in, beside last_chunk_size and last_difficulty.
alter table public.user_verses
  add column if not exists last_mode text
    check (last_mode is null or last_mode in ('voice', 'typing'));

-- Time studied adds typed time to recorded time.
create or replace function public.get_total_time_studied(p_user_id uuid)
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select (coalesce(sum(a.recording_duration_ms), 0) + coalesce(sum(a.typing_duration_ms), 0))::bigint
  from public.session_attempts as a
  where a.user_id = p_user_id and p_user_id = (select auth.uid());
$$;

revoke execute on function public.get_total_time_studied(uuid) from public, anon;
grant execute on function public.get_total_time_studied(uuid) to authenticated;

-- Same body as 20261111213629_account_translation.sql, except: a typed session never masters a verse,
-- and Time to Master adds typed time before the mastery. A verse with no durations at all stays out.
create or replace function public.update_user_stats()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  min_words int;
begin
  select value::int into min_words from app_config where key = 'stats_min_words';
  if min_words is null then min_words := 600; end if;

  insert into user_stats (user_id, total_words_mastered, updated_at)
  select
    user_id,
    coalesce(sum(word_count), 0) as total_words,
    now()
  from (
    select distinct on (user_id, book, chapter, verse_start, verse_end)
      user_id,
      word_count
    from session_attempts
    where difficulty = 'hard' and accuracy >= 90 and word_count is not null
      and mode is distinct from 'typing'
    order by user_id, book, chapter, verse_start, verse_end, created_at
  ) first_masteries
  group by user_id
  on conflict (user_id) do update set
    total_words_mastered = excluded.total_words_mastered,
    updated_at = now();

  -- Deduplicating can drop an account below the threshold; its old estimate goes too.
  update user_stats
  set avg_time_per_word_ms = null, updated_at = now()
  where total_words_mastered < min_words and avg_time_per_word_ms is not null;

  with mastery_points as (
    select distinct on (user_id, book, chapter, verse_start, verse_end)
      user_id,
      book, chapter, verse_start, verse_end,
      created_at as mastery_time,
      word_count
    from session_attempts
    where difficulty = 'hard' and accuracy >= 90
      and mode is distinct from 'typing'
    order by user_id, book, chapter, verse_start, verse_end, created_at
  ),
  verse_times as (
    select
      m.user_id,
      m.book, m.chapter, m.verse_start, m.verse_end,
      m.word_count,
      case when count(a.recording_duration_ms) + count(a.typing_duration_ms) = 0 then null
        else coalesce(sum(a.recording_duration_ms), 0) + coalesce(sum(a.typing_duration_ms), 0)
      end as total_time
    from mastery_points m
    join session_attempts a on
      a.user_id = m.user_id
      and a.book = m.book
      and a.chapter = m.chapter
      and a.verse_start = m.verse_start
      and a.verse_end = m.verse_end
      and a.created_at <= m.mastery_time
    where m.word_count is not null and m.word_count > 0
    group by m.user_id, m.book, m.chapter, m.verse_start, m.verse_end, m.word_count
  ),
  user_averages as (
    select
      user_id,
      avg(total_time::float / word_count) as avg_time_per_word
    from verse_times
    group by user_id
  )
  update user_stats s
  set
    avg_time_per_word_ms = ua.avg_time_per_word,
    updated_at = now()
  from user_averages ua
  where s.user_id = ua.user_id
    and s.total_words_mastered >= min_words;
end;
$$;
