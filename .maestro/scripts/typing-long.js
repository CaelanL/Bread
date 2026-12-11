// Adds Romans 8:31-39 (a passage taller than the typed card) to reader-a for typing-long; output.verse is
// its client id. Runs only against the seed database.
const host = (API_URL.match(/^https?:\/\/([^:/]+)/) || [])[1];
const isLocal = host === '127.0.0.1' || host === 'localhost' || /^(10|192\.168)\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
if (!isLocal) throw new Error('typing-long requires local Supabase');

const session = json(http.post(API_URL + '/auth/v1/token?grant_type=password', {
  headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'reader-a@example.test', password: 'password123' }),
}).body);
if (!session.access_token) throw new Error('Local seed sign-in failed');
const row = json(http.post(API_URL + '/rest/v1/rpc/add_verse', {
  headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    p_book: 'Romans', p_chapter: 8, p_verse_start: 31, p_verse_end: 39, p_version: 'ESV',
    p_collection_client_id: 'seed-psalms', p_keep_restored_version: false,
  }),
}).body);
if (!row.client_id) throw new Error('add_verse failed: ' + JSON.stringify(row));
output.verse = row.client_id;
