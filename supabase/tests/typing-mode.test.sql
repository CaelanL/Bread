-- Typed sessions (docs/features/typing.md): a marker and their own time on session_attempts, a ceiling of
-- 5 s per word, time studied sums both modes, and a typed row never masters a verse. Uses the seed logins.
-- All writes roll back.
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

select set_config('test.reader_a', (select id::text from auth.users where email = 'reader-a@example.test'), true);
select set_config('test.reader_b', (select id::text from auth.users where email = 'reader-b@example.test'), true);

set local role authenticated;
select set_config('request.jwt.claim.sub', current_setting('test.reader_a'), true);

select set_config('test.time_before', public.get_total_time_studied(current_setting('test.reader_a')::uuid)::text, true);

select lives_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, recording_duration_ms, word_count)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'medium', 1, 80, 30000, 50)$$, current_setting('test.reader_a')),
  'An old client''s insert, with no new columns, still works');
select lives_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode, typing_duration_ms)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'medium', 1, 90, 20, 'typing', 60000)$$, current_setting('test.reader_a')),
  'A typed session saves its marker and typing time');
select is(public.get_total_time_studied(current_setting('test.reader_a')::uuid),
  current_setting('test.time_before')::bigint + 90000,
  'Time studied adds voice and typed time');

select set_config('request.jwt.claim.sub', current_setting('test.reader_b'), true);
select is(public.get_total_time_studied(current_setting('test.reader_a')::uuid), 0::bigint,
  'Reader B reads no time for reader A');
select set_config('request.jwt.claim.sub', current_setting('test.reader_a'), true);

select lives_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode, typing_duration_ms)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'hard', 1, 90, 20, 'typing', 100000)$$, current_setting('test.reader_a')),
  'Typing time of exactly 5 s per word saves');
select throws_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode, typing_duration_ms)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'hard', 1, 90, 20, 'typing', 100001)$$, current_setting('test.reader_a')),
  '23514', null, 'Typing time over 5 s per word is refused');
select throws_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, mode, typing_duration_ms)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'hard', 1, 90, 'typing', 1000)$$, current_setting('test.reader_a')),
  '23514', null, 'Typing time without a word count is refused');
select throws_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'hard', 1, 90, 20, 'bogus')$$, current_setting('test.reader_a')),
  '23514', null, 'An unknown mode is refused');
select throws_ok(
  format($$insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode, typing_duration_ms)
    values (%L, 'Psalms', 23, 1, 3, 'ESV', 'hard', 1, 90, 20, 'typing', -1)$$, current_setting('test.reader_a')),
  '23514', null, 'Negative typing time is refused');

-- The remembered mode on a verse: the owner saves it, another reader can't.
select set_config('test.a_verse', (select id::text from public.user_verses where client_id = 'seed-psalm-23-1-3'), true);
select lives_ok(format($$update public.user_verses set last_mode = 'typing' where id = %L$$, current_setting('test.a_verse')),
  'Reader A saves typing as their verse''s mode');
select throws_ok(format($$update public.user_verses set last_mode = 'bogus' where id = %L$$, current_setting('test.a_verse')),
  '23514', null, 'An unknown verse mode is refused');
select set_config('request.jwt.claim.sub', current_setting('test.reader_b'), true);
update public.user_verses set last_mode = 'voice' where id = current_setting('test.a_verse')::uuid;
reset role;
select is((select last_mode from public.user_verses where id = current_setting('test.a_verse')::uuid), 'typing',
  'Reader B cannot change reader A''s verse mode');

-- Time to Master: a typed session's time counts, but it is never the mastering session.
insert into public.app_config (key, value) values ('stats_min_words', '1')
  on conflict (key) do update set value = excluded.value;

insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, recording_duration_ms, word_count, mode, typing_duration_ms, created_at)
values
  (current_setting('test.reader_b')::uuid, 'John', 3, 16, 16, 'ESV', 'hard', 1, 100, null, 25, 'typing', 50000, now() - interval '2 days'),
  (current_setting('test.reader_b')::uuid, 'John', 3, 16, 16, 'ESV', 'hard', 1, 92, 30000, 25, null, null, now() - interval '1 day');
select public.update_user_stats();
select is((select total_words_mastered from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 25,
  'A verse mastered by voice after a typed Hard 100 counts its words once');
select is((select avg_time_per_word_ms::numeric from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 3200::numeric,
  'Time to Master adds the typed time before the voice mastery');

insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, mode, typing_duration_ms, created_at)
values (current_setting('test.reader_b')::uuid, 'Romans', 8, 28, 28, 'ESV', 'hard', 1, 100, 20, 'typing', 40000, now() - interval '1 day');
select public.update_user_stats();
select is((select total_words_mastered from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 25,
  'A verse with only a typed Hard 100 adds no words mastered');
select is((select avg_time_per_word_ms::numeric from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 3200::numeric,
  'A verse with only a typed Hard 100 stays out of Time to Master');

-- A mastered verse with no durations at all stays out of the average, as before.
insert into public.session_attempts (user_id, book, chapter, verse_start, verse_end, version, difficulty, chunk_size, accuracy, word_count, created_at)
values (current_setting('test.reader_b')::uuid, 'Psalms', 1, 1, 1, 'ESV', 'hard', 1, 95, 10, now() - interval '1 day');
select public.update_user_stats();
select is((select total_words_mastered from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 35,
  'A voice mastery with no recorded time still adds its words');
select is((select avg_time_per_word_ms::numeric from public.user_stats where user_id = current_setting('test.reader_b')::uuid), 3200::numeric,
  'A mastered verse with no recorded time stays out of the average');

-- Voice-only numbers are unchanged: reader A's seed mastery of John 3:16 (30 s, 25 words).
select is((select avg_time_per_word_ms::numeric from public.user_stats where user_id = current_setting('test.reader_a')::uuid), 1200::numeric,
  'A voice-only reader''s Time to Master is unchanged');

select * from finish();
rollback;
