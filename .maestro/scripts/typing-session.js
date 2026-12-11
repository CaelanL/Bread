// After a typed session on reader-a's Psalm 23:1-3: exactly one typed attempt, its typing time inside the
// ceiling and no recording time, and the verse's progress untouched. Runs only against the seed database.
const host = (API_URL.match(/^https?:\/\/([^:/]+)/) || [])[1];
const isLocal = host === '127.0.0.1' || host === 'localhost' || /^(10|192\.168)\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
if (!isLocal) throw new Error('typing-session requires local Supabase');

const session = json(http.post(API_URL + '/auth/v1/token?grant_type=password', {
  headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'reader-a@example.test', password: 'password123' }),
}).body);
if (!session.access_token) throw new Error('Local seed sign-in failed');
const headers = { apikey: ANON_KEY, Authorization: 'Bearer ' + session.access_token };
const get = (path) => json(http.get(API_URL + '/rest/v1/' + path, { headers: headers }).body);

const typed = get('session_attempts?select=mode,typing_duration_ms,recording_duration_ms,word_count,difficulty,chunk_size&book=eq.Psalms&chapter=eq.23&mode=eq.typing');
if (typed.length !== 1) throw new Error('Expected one typed attempt, found ' + typed.length);
const row = typed[0];
if (row.recording_duration_ms !== null) throw new Error('A typed attempt has recording time');
if (!(row.typing_duration_ms >= 0 && row.typing_duration_ms <= row.word_count * 5000)) {
  throw new Error('Typing time ' + row.typing_duration_ms + ' is outside 0..' + row.word_count * 5000);
}
if (row.difficulty !== DIFFICULTY) throw new Error('Expected a ' + DIFFICULTY + ' attempt, got ' + row.difficulty);

const verse = get('user_verses?select=progress,last_practiced_at,last_mode&client_id=eq.seed-psalm-23-1-3')[0];
if (verse.last_practiced_at !== null) throw new Error('A typed session set last_practiced_at');
for (const level of ['easy', 'medium', 'hard']) {
  if (verse.progress[level].bestAccuracy !== null || verse.progress[level].completed) throw new Error('A typed session moved ' + level + ' progress');
}
if (verse.last_mode !== 'typing') throw new Error('The verse remembers ' + verse.last_mode + ', not typing');
