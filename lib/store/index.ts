/**
 * Zustand Store for User Data
 *
 * Centralized state management for collections and verses.
 * Data is fetched from Supabase and cached in memory.
 * Components subscribe and auto-update when data changes.
 */

import { DailyLimitError, fetchVerse, warmVerseText, whenForegroundIdle } from '@/lib/api/bible';
import { sessionUserId, supabase } from '@/lib/api/client';
import { perfMark } from '@/lib/api/dev-timing';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CURATED_COLLECTIONS } from '@/lib/collections/catalog';
import { importCollection } from '@/lib/collections/import';
import { validateCollectionPassages } from '@/lib/collections/passages';
import { readCollectionSavers } from '@/lib/collections/savers';
import type { CollectionIconKey } from '@/lib/collections/icons';
import { BIBLE_VERSIONS, type ColorMode } from '@/lib/settings';
import type { LibraryView } from '@/lib/layout';
import { composeDisplayName } from '@/lib/shared/display-name';
import { isSharedRole, normalizeInviteCode } from '@/lib/shared/invite-code';
import { getSharedMembers, type SharedMember } from '@/lib/shared/invites';
import { canEditShared, collectionRemoval, type ProgressCell, type SharedReference } from '@/lib/shared/progress';
import type { BibleVersion, Collection, Difficulty, SavedVerse, SharedCollectionInfo, SharedRole, SortOption, StudyMode, VerseProgress } from '@/lib/storage';
import { DEFAULT_COLLECTION_ID, DEFAULT_PROGRESS, DEFAULT_SORT, IN_PROGRESS_COLLECTION_ID, MASTERED_COLLECTION_ID, formatVerseReference, parseCollectionRow, parseProgress, parseVerseRowExtras, updateCollectionSort, updateVerseStudyPrefs } from '@/lib/storage';
import { showErrorToast } from '@/lib/toast';
import type { Database } from '@/supabase/database.types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert } from 'react-native';
import { create } from 'zustand';
import { pickPreload } from './preload';
import { parseSnapshot, serializeSnapshot, snapshotKey, type SnapshotData } from './snapshot';

import {
  getInProgressSort,
  getMasteredSort,
  setInProgressSort as persistInProgressSort,
  setMasteredSort as persistMasteredSort,
} from './library-sort';
import { computeNextSrState, hasPracticed, isDueForReview } from './review';
import { DEFAULT_MAX_INTERVAL_DAYS, MAX_USER_MAX_INTERVAL_DAYS, MIN_USER_MAX_INTERVAL_DAYS } from './review-config';
import { isVisible, mayBeMissing, onePerReference, planCollapse, planMoves, referenceKey, seedTranslation, type VerseRecord } from './translation';

const COLOR_MODE_KEY = 'app_color_mode';
const HIDE_VERSE_TEXT_KEY = 'app_hide_verse_text';
const LIBRARY_VIEW_KEY = 'library_view';
// Local cache of the account translation (profiles.translation).
const BIBLE_VERSION_KEY = 'app_bible_version';
const KEPT_NOTICES_KEY = 'translation_kept_notices';
const REVIEW_MAX_INTERVAL_DAYS_KEY = 'review_max_interval_days';

// ============ CONSTANTS ============

const DEFAULT_COLLECTION: Collection = {
  id: DEFAULT_COLLECTION_ID,
  name: 'My Verses',
  isDefault: true,
  createdAt: 0,
};

const MASTERED_COLLECTION: Collection = {
  id: MASTERED_COLLECTION_ID,
  name: 'Mastered',
  isDefault: false,
  isVirtual: true,
  icon: 'checkmark.circle.fill',
  iconColor: '#22c55e',
  createdAt: 0,
};

const IN_PROGRESS_COLLECTION: Collection = {
  id: IN_PROGRESS_COLLECTION_ID,
  name: 'In Progress',
  isDefault: false,
  isVirtual: true,
  icon: 'hourglass',
  iconColor: '#f59e0b',
  createdAt: 0,
};

// My Verses (a stand-in until the server makes it), then the virtual collections, then the rest.
function withPinned(collections: Collection[]): Collection[] {
  return [
    collections.find((c) => c.isDefault) ?? DEFAULT_COLLECTION,
    MASTERED_COLLECTION,
    IN_PROGRESS_COLLECTION,
    ...collections.filter((c) => !c.isDefault),
  ];
}

// ============ STORE INTERFACE ============

interface AppState {
  // Data
  collections: Collection[];
  verses: SavedVerse[];
  masteredVerses: SavedVerse[];
  curatedSaverCounts: Partial<Record<string, number>>;
  // Shared collections the user belongs to, by shared_collections.id. See docs/features/shared-collections.md.
  sharedCollections: Record<string, SharedCollectionInfo>;
  // Members × references of a shared collection, fetched when it opens. By shared_collections.id.
  sharedProgress: Record<string, SharedProgress>;

  // Settings
  colorMode: ColorMode;
  /** Device pref: collection rows and Study setup show references without the verse text. */
  hideVerseText: boolean;
  /** Device pref: the Library as a grid or a list on the iPhone Duo; null until chosen (window-layouts.md#library). */
  libraryView: LibraryView | null;
  bibleVersion: BibleVersion;
  // profiles.display_name: what members of a shared collection see ("Caelan L."). Null until saved.
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  reviewMaxIntervalDays: number;

  // Sort preferences for virtual collections (device-local; mirrored to AsyncStorage)
  masteredSort: SortOption;
  inProgressSort: SortOption;

  // Loading states
  /** Something to paint: the saved snapshot or the server's rows. */
  hydrated: boolean;
  /** Where the first paint came from; 'server' once the account's first wave has settled. */
  hydratedFrom: 'snapshot' | 'server' | null;
  /** The server's collections, verses, mastered rows and shared groups were all applied for this account. */
  synced: boolean;
  /** The account's profile row was read this run (false offline): names and `welcomeSeen` are the server's. */
  profileLoaded: boolean;
  /** profiles.welcome_v2_seen_at is set: the 2.0 walkthrough needs no claim (lib/welcome.ts). */
  welcomeSeen: boolean;
  /** When this run last saved a session (its progress or its attempt); Home reloads its streak and monthly verse after it. */
  lastSessionAt: number | null;
  collectionsLoading: boolean;
  collectionOrderSaving: boolean;
  versesLoading: boolean;
  masteredLoading: boolean;

  // Error state
  error: string | null;

  // Actions - Fetch
  fetchCollections: () => Promise<boolean>;
  fetchVerses: () => Promise<boolean>;
  fetchMasteredVerses: () => Promise<boolean>;
  fetchCuratedSaverCounts: (signal?: AbortSignal) => Promise<boolean>;
  fetchSharedCollections: () => Promise<boolean>;
  /** Starts an account: the server's library, with its saved library painted meanwhile. Called by lib/auth/account.ts. */
  hydrate: (userId: string) => Promise<void>;
  /** The account's saved library only, nothing on the network (lib/auth/account.ts). */
  paintSnapshot: (userId: string) => Promise<void>;
  /**
   * The stored user's session still isn't restored after the splash failsafe and nothing was
   * painted: show the library empty with the load error, still signed in (lib/auth/context.tsx).
   */
  showOffline: (userId: string) => Promise<void>;
  refresh: () => Promise<void>;
  /**
   * True once `synced`. Waits for the running wave, then refreshes once; false if still not synced.
   * Anything that decides from library data a snapshot may have wrong (delete counts, name steps) waits on it.
   */
  whenSynced: () => Promise<boolean>;
  /** Warms these verses' text ahead of the rest (a collection opening). */
  preloadVerseText: (verses: SavedVerse[]) => void;
  clearError: () => void;
  /** A session's attempt row is saved (the streak reads those rows). */
  markSessionSaved: () => void;

  // Actions - Settings
  setColorMode: (mode: ColorMode) => Promise<void>;
  setHideVerseText: (hide: boolean) => Promise<void>;
  setLibraryView: (view: LibraryView) => Promise<void>;
  setBibleVersion: (version: BibleVersion) => Promise<void>;
  setName: (firstName: string, lastName: string) => Promise<void>;
  setReviewMaxIntervalDays: (days: number) => Promise<void>;

  // Actions - Collections
  addCollection: (name: string, iconKey?: CollectionIconKey) => Promise<Collection>;
  importCuratedCollection: (catalogId: string) => Promise<{ collectionId: string; loaded: boolean }>;
  setCollectionIcon: (id: string, iconKey: CollectionIconKey) => Promise<void>;
  renameCollection: (id: string, name: string) => Promise<void>;
  reorderCollections: (ids: string[]) => Promise<void>;
  deleteCollection: (id: string) => Promise<void>;
  setCollectionSort: (collectionId: string, sort: SortOption) => Promise<void>;

  // Actions - Shared collections. Every failure throws for the caller's toast; nothing is queued.
  shareCollection: (collectionId: string) => Promise<{ sharedId: string; code: string }>;
  stopSharing: (sharedId: string) => Promise<void>;
  mintInvite: (sharedId: string) => Promise<{ code: string; expiresAt: string }>;
  joinSharedCollection: (code: string) => Promise<string>;
  fetchSharedProgress: (sharedId: string) => Promise<boolean>;
  /** Syncs the copy, then reads the grid and the library alongside; `pull` (pull to refresh) also reads the mastered list. */
  openSharedCollection: (sharedId: string, options?: { pull?: boolean }) => Promise<boolean>;
  leaveSharedCollection: (sharedId: string) => Promise<void>;
  removeSharedMember: (sharedId: string, userId: string) => Promise<void>;
  setSharedMemberRole: (sharedId: string, userId: string, role: Exclude<SharedRole, 'owner'>) => Promise<void>;

  // Actions - Verses
  addVerse: (
    verse: Omit<SavedVerse, 'id' | 'createdAt' | 'progress' | 'collectionId' | 'version'>,
    collectionId: string,
  ) => Promise<SavedVerse>;
  copyVerseToCollection: (verseId: string, collectionId: string) => Promise<void>;
  deleteVerse: (id: string, collectionId: string) => Promise<{ wasMastered: boolean }>;
  updateVerseProgress: (
    id: string,
    difficulty: Difficulty,
    accuracy: number,
    fullSession?: boolean,
  ) => Promise<void>;
  resetVerseProgress: (id: string) => Promise<void>;
  setVerseStudyPrefs: (id: string, chunkSize: number, difficulty: Difficulty, mode: StudyMode) => void;

  // Reset
  clear: () => void;
}

/** The grid's inputs. `failed` keeps the last good data (fetchedAt 0 if none) and asks for a retry. */
export interface SharedProgress {
  members: SharedMember[];
  references: SharedReference[];
  cells: ProgressCell[];
  fetchedAt: number;
  failed: boolean;
}

// ============ HELPERS ============

async function getCurrentUserId(): Promise<string> {
  const userId = await sessionUserId();
  if (!userId) throw new Error('Not authenticated');
  return userId;
}

let accountGeneration = 0;

// ---- The three rules every action follows (the coverage list is in the feature's plan.md). ----

/**
 * Rule 1, account: the account an action started with (`const generation = accountGeneration`
 * before its first await) is still the signed-in one. Every step after an await (apply, rollback,
 * retry, refetch, snapshot) checks it, or drops its result.
 */
function sameAccount(generation: number | undefined): boolean {
  return generation === accountGeneration;
}

/** Rule 1: `setState` for the account that started the action only. Applies and rollbacks go through it. */
function setFor(generation: number, update: Partial<AppState> | ((state: AppState) => Partial<AppState>)) {
  if (sameAccount(generation)) useAppStore.setState(update);
}

/**
 * Rule 2, deletes in flight: the verse entries (`id|collectionId`) an optimistic delete has taken
 * out and the server hasn't answered for. Every read of the verse list leaves them out, so they
 * stay gone until the delete succeeds (gone for good) or fails (only that entry comes back).
 */
let pendingVerseDeletes = new Set<string>();
const entryKey = (v: Pick<SavedVerse, 'id' | 'collectionId'>) => `${v.id}|${v.collectionId}`;
const withoutPendingDeletes = (verses: SavedVerse[]) =>
  pendingVerseDeletes.size === 0 ? verses : verses.filter((v) => !pendingVerseDeletes.has(entryKey(v)));

/**
 * Rule 3, translation and name: a write that depends on the account's translation or name (add,
 * copy, import, join, share, a shared copy's sync) waits for the profile and library (`whenSynced`),
 * and fails visibly when they can't be read.
 */
async function requireSynced(): Promise<void> {
  if (!(await useAppStore.getState().whenSynced())) {
    throw new Error("Couldn't load your library. Check your connection and try again.");
  }
}
// The account `hydrate` started, for reads that need its id. Null after `clear()`.
let accountUserId: string | null = null;
// The running library wave (hydrate's or refresh's), for `whenSynced`. Never rejects.
let accountLoad: Promise<unknown> = Promise.resolve();

// The library reads that applied server rows this generation (not merely returned: a read that
// lands after a change made during it keeps the change). All four make the store `synced`.
type LibraryRead = 'collections' | 'verses' | 'mastered' | 'shared';
let applied = new Set<LibraryRead>();
const allApplied = () => applied.size === 4;

function inSharedCollection(state: Pick<AppState, 'verses' | 'collections'>, verseId: string): boolean {
  return state.verses.some((v) => v.id === verseId && state.collections.some((c) => c.id === v.collectionId && c.sharedId));
}
let saverReadGeneration = 0;

async function getCollectionWriteSession(generation: number) {
  const result = await supabase.auth.getSession().catch((error: unknown) => {
    if (sameAccount(generation)) throw error;
    return null;
  });
  if (!result || !sameAccount(generation)) return null;
  if (result.error) throw result.error;
  if (!result.data.session) throw new Error('Not authenticated');
  return result.data.session;
}

type VerseRow = Database['public']['Tables']['user_verses']['Row'];
// The shared client isn't typed with Database; this view of it is, for the shared-collection calls.
const db: SupabaseClient<Database> = supabase;
type VerseMembershipRow = { user_verses: VerseRow; added_at: string };
type ProgressGuardRow = Database['public']['Functions']['save_verse_progress']['Returns'][number];

function parseVerseMembership(row: VerseRow, collectionId: string, addedAt: string): SavedVerse {
  return {
    id: row.client_id,
    collectionId,
    book: row.book,
    chapter: row.chapter,
    verseStart: row.verse_start,
    verseEnd: row.verse_end,
    version: row.version as BibleVersion,
    createdAt: new Date(addedAt).getTime(),
    progress: parseProgress(row.progress),
    ...parseVerseRowExtras(row),
  };
}

function isBibleVersion(value: unknown): value is BibleVersion {
  return BIBLE_VERSIONS.some((version) => version.value === value);
}

type VerseIdentityRow = Pick<VerseRow, 'id' | 'client_id' | 'book' | 'chapter' | 'verse_start' | 'verse_end' | 'version' | 'progress' | 'deleted_at' | 'updated_at'>;
type HeldVerse = VerseRecord & { clientId: string; updatedAt: string };
const VERSE_IDENTITY_COLUMNS = 'id, client_id, book, chapter, verse_start, verse_end, version, progress, deleted_at, updated_at';

function toRecord(row: VerseIdentityRow): HeldVerse {
  return {
    id: row.id,
    clientId: row.client_id,
    book: row.book,
    chapter: row.chapter,
    verseStart: row.verse_start,
    verseEnd: row.verse_end,
    version: row.version,
    progress: parseProgress(row.progress),
    deleted: row.deleted_at !== null,
    updatedAt: row.updated_at,
  };
}

// Translation sync and switches touch every verse row, so they run one at a time.
let translationWork: Promise<unknown> = Promise.resolve();
function queueTranslationWork<T>(work: () => Promise<T>): Promise<T> {
  const next = translationWork.then(work, work);
  translationWork = next.catch(() => undefined);
  return next;
}

// The latest translation picked and not yet saved. Sync leaves the store alone meanwhile.
let requestedTranslation: BibleVersion | null = null;

// No offline queue (invariant 10): say so, and the next hydrate or pull to refresh retries.
// A sync for an account that has since signed out says nothing.
function reportSyncFailure(generation: number) {
  return (e: unknown) => {
    if (!sameAccount(generation)) return;
    console.error('[STORE] Failed to sync translation:', e);
    showErrorToast("Couldn't line your verses up with your translation. Pull to refresh to try again.");
  };
}

// The winner takes the losers' collections, then the losers are deleted for good, so a
// reset or removed winner is never replaced by its twin. session_attempts has no foreign
// key to user_verses, so their history stays.
// Each loser is deleted only while it is the row that was read (same `updated_at`): progress saved
// on it since (this device or another) makes the delete remove nothing. Returns the losers deleted.
async function collapseVerse(winner: HeldVerse, losers: HeldVerse[]): Promise<HeldVerse[]> {
  const loserIds = losers.map(({ id }) => id);
  const { data: links, error } = await supabase
    .from('verse_collections')
    .select('collection_id, added_at')
    .in('verse_id', loserIds);
  if (error) throw error;
  if (links.length > 0) {
    const { error: linkError } = await supabase
      .from('verse_collections')
      .upsert(
        links.map(({ collection_id, added_at }) => ({ verse_id: winner.id, collection_id, added_at })),
        { onConflict: 'verse_id,collection_id', ignoreDuplicates: true },
      );
    if (linkError) throw linkError;
  }

  const deleted: HeldVerse[] = [];
  for (const loser of losers) {
    const { data, error: deleteError } = await supabase.from('user_verses').delete()
      .eq('id', loser.id).eq('updated_at', loser.updatedAt).select('id');
    if (deleteError) throw deleteError;
    if (data.length > 0) deleted.push(loser);
  }
  return deleted;
}

async function isAvailableIn(verse: HeldVerse, translation: BibleVersion): Promise<boolean> {
  try {
    const { verses } = await fetchVerse(formatVerseReference(verse), translation);
    for (let n = verse.verseStart; n <= verse.verseEnd; n++) {
      if (!verses?.[n]?.trim()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes every verse follow the account translation: collapses two active translations
 * of one reference into the row with better progress, then moves each reference to
 * `translation` (`planMoves`). A verse the translation leaves out keeps its version.
 * Returns those kept rows, and whether anything was collapsed or moved. `rows` saves a read
 * when the caller already has them.
 */
async function alignVerses(userId: string, translation: BibleVersion, rows?: VerseIdentityRow[]): Promise<{ kept: HeldVerse[]; changed: boolean }> {
  let records = (rows ?? await readVerseIdentities(userId)).map(toRecord);

  // A loser that changed since `records` was read stays; the rows are read again and the
  // collapse picked again from them, once. Still changing after that is an error, retried by the
  // next hydrate or pull to refresh.
  const merged = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    let changedSince = false;
    for (const { winner, losers } of planCollapse(records, translation)) {
      const deleted = await collapseVerse(winner, losers);
      for (const { id } of deleted) merged.add(id);
      if (deleted.length < losers.length) changedSince = true;
    }
    records = records.filter(({ id }) => !merged.has(id));
    if (!changedSince) break;
    if (attempt === 1) throw new Error('Verses changed during the translation sync');
    records = (await readVerseIdentities(userId)).map(toRecord);
  }

  const kept = new Set<string>();
  const available = new Map<string, boolean>();
  for (const { id } of planMoves(records, translation)) {
    const record = records.find((r) => r.id === id)!;
    if (record.version === translation || !mayBeMissing(record)) continue;
    const key = referenceKey(record);
    if (!available.has(key)) available.set(key, await isAvailableIn(record, translation));
    if (!available.get(key)) kept.add(id);
  }

  const moves = planMoves(records, translation, ({ id }) => kept.has(id));
  // Rows giving the translation up go first, so two rows never share it.
  for (const { id, version } of moves.filter((move) => move.version !== translation)) {
    const { error } = await supabase.from('user_verses').update({ version }).eq('id', id);
    if (error) throw error;
  }
  const movers = moves.filter((move) => move.version === translation).map(({ id }) => id);
  if (movers.length > 0) {
    const { error } = await supabase.from('user_verses').update({ version: translation }).in('id', movers);
    if (error) throw error;
  }
  return {
    kept: records.filter(({ id }) => kept.has(id)).filter(isVisible),
    changed: merged.size > 0 || moves.length > 0,
  };
}

/** Tells the user, once per verse and translation, which verses stayed in their old translation. */
async function tellKeptVerses(kept: HeldVerse[], translation: BibleVersion) {
  let told: string[] = [];
  try {
    told = JSON.parse((await AsyncStorage.getItem(KEPT_NOTICES_KEY)) ?? '[]');
  } catch (e) {
    console.error('[STORE] Failed to read translation notices:', e);
  }
  const fresh = kept.filter(({ clientId }) => !told.includes(`${clientId}:${translation}`));
  if (fresh.length === 0) return;

  const references = [...new Set(fresh.map((verse) => formatVerseReference(verse)))];
  Alert.alert(
    `Not in the ${translation}`,
    references.length === 1
      ? `${references[0]} isn't in the ${translation}, so it stays in the ${fresh[0].version}.`
      : `${references.slice(0, -1).join(', ')} and ${references[references.length - 1]} aren't in the ${translation}, so they stay in their current translation.`,
  );
  try {
    await AsyncStorage.setItem(KEPT_NOTICES_KEY, JSON.stringify([...told, ...fresh.map(({ clientId }) => `${clientId}:${translation}`)]));
  } catch (e) {
    console.error('[STORE] Failed to save translation notices:', e);
  }
}

// ============ SAVED LIBRARY ============

/**
 * Saves the library for the next launch's first frame (lib/store/snapshot.ts holds the allowlist).
 * Only from server-applied state: once synced, after each wave, and after a write the server
 * confirmed; never from a subscriber, which would save unconfirmed study prefs. The generation is
 * checked with no await before `setItem`, so a late write for an account that has left saves nothing.
 */
function saveSnapshot(generation: number) {
  const state = useAppStore.getState();
  if (!sameAccount(generation) || !state.synced || !accountUserId || pendingWrites > 0) return;
  AsyncStorage.setItem(snapshotKey(accountUserId), serializeSnapshot(state, Date.now()))
    .catch((e) => console.error('[STORE] Failed to save the library snapshot:', e));
}

// Optimistic writes in flight this generation. The snapshot waits for them, so it never saves a
// change the server may still refuse; the last one to settle saves it.
let pendingWrites = 0;

async function confirming<T>(generation: number, write: () => Promise<T>): Promise<T> {
  pendingWrites++;
  try {
    return await write();
  } finally {
    if (sameAccount(generation)) {
      pendingWrites--;
      saveSnapshot(generation);
    }
  }
}

function snapshotState(data: SnapshotData): Partial<AppState> {
  return {
    collections: withPinned(data.collections),
    verses: data.verses,
    masteredVerses: data.masteredVerses,
    sharedCollections: data.sharedCollections,
    ...data.names,
    hydrated: true,
    hydratedFrom: 'snapshot',
    collectionsLoading: false,
    versesLoading: false,
    masteredLoading: false,
  };
}

const PROFILE_COLUMNS = 'translation, display_name, first_name, last_name, welcome_v2_seen_at';

async function readProfile(userId: string) {
  const { data, error } = await supabase.from('profiles').select(PROFILE_COLUMNS).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data;
}

async function readVerseIdentities(userId: string): Promise<VerseIdentityRow[]> {
  const { data, error } = await supabase.from('user_verses').select(VERSE_IDENTITY_COLUMNS).eq('user_id', userId);
  if (error) throw error;
  return data;
}

/**
 * Loads an account in one wave, queued with other translation work: the profile, the verse
 * identity rows and the four library reads together. Then one update sets the translation
 * (unless a switch is in flight), the name and `hydrated`, so nothing can act on a stale
 * translation or name. An account with no profile gets this device's translation, which is how
 * devices from before account translations carry their choice over. Last, the verses are lined up
 * with the translation, and re-read only if that moved something or the translation changed.
 * The cached translation stands in when the profile can't be read (offline). A failed profile,
 * identity or alignment step throws at the end, after `hydrated`, for `reportSyncFailure`.
 * `launch`: retry failed library reads once after 500ms, then toast or warm the verse text.
 */
async function loadAccount(generation: number, userId: string, launch: boolean) {
  const store = useAppStore.getState;
  const cached = store().bibleVersion;
  const [[profile, identity], fetched] = await Promise.all([
    Promise.allSettled([readProfile(userId), readVerseIdentities(userId)]),
    Promise.all([store().fetchCollections(), store().fetchVerses(), store().fetchMasteredVerses(), store().fetchSharedCollections()]),
  ]);
  if (!sameAccount(generation)) return;
  let [collectionsOk, versesOk, masteredOk, sharedOk] = fetched;
  if (launch && fetched.includes(false)) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!sameAccount(generation)) return;
    [collectionsOk, versesOk, masteredOk, sharedOk] = await Promise.all([
      collectionsOk || store().fetchCollections(),
      versesOk || store().fetchVerses(),
      masteredOk || store().fetchMasteredVerses(),
      sharedOk || store().fetchSharedCollections(),
    ]);
    if (!sameAccount(generation)) return;
  }

  // A read dropped to keep a change made during it (study prefs on a snapshot paint) reads once more.
  if (collectionsOk && versesOk && masteredOk && sharedOk && !allApplied()) {
    await Promise.all([
      applied.has('collections') || store().fetchCollections(),
      applied.has('verses') || store().fetchVerses(),
      applied.has('mastered') || store().fetchMasteredVerses(),
    ]);
    if (!sameAccount(generation)) return;
  }

  let failure: unknown = null;
  let translation: BibleVersion | null = null;
  const updates: Partial<AppState> = { hydrated: true, hydratedFrom: 'server' };
  if (profile.status === 'rejected') {
    failure = profile.reason;
  } else {
    const data = profile.value;
    Object.assign(updates, {
      displayName: data?.display_name ?? null,
      firstName: data?.first_name ?? null,
      lastName: data?.last_name ?? null,
      profileLoaded: true,
      welcomeSeen: !!data?.welcome_v2_seen_at,
    });
    if (data?.translation) {
      // A newer app version may know translations this one doesn't. Leave it alone.
      if (isBibleVersion(data.translation)) translation = data.translation;
    } else if (identity.status === 'rejected') {
      failure = identity.reason;
    } else {
      // No profile yet: keep the verses where most of them already are.
      const seeded = seedTranslation(identity.value.map(toRecord), cached, isBibleVersion);
      const { error } = await supabase.from('profiles').upsert({ user_id: userId, translation: seeded });
      if (!sameAccount(generation)) return;
      if (error) failure = error;
      else translation = seeded;
    }
    // A missing profile that couldn't be seeded isn't loaded.
    if (failure) updates.profileLoaded = store().profileLoaded;
  }
  // Name and translation decisions wait for `synced`, so it needs the profile too.
  updates.synced = store().synced || (allApplied() && !failure);
  if (translation && requestedTranslation === null) updates.bibleVersion = translation;
  useAppStore.setState(updates);
  perfMark('hydrated');
  saveSnapshot(generation);
  if (updates.bibleVersion) {
    AsyncStorage.setItem(BIBLE_VERSION_KEY, updates.bibleVersion).catch((e) => {
      console.error('[STORE] Failed to cache bibleVersion:', e);
    });
  }
  const libraryOk = collectionsOk && versesOk && masteredOk && sharedOk;
  if (launch) {
    if (libraryOk) useAppStore.setState({ error: null });
    else showErrorToast('Some data failed to load. Pull to refresh.');
  }

  if (translation) {
    if (identity.status === 'rejected') throw identity.reason;
    let aligned: Awaited<ReturnType<typeof alignVerses>>;
    try {
      aligned = await alignVerses(userId, translation, identity.value);
    } catch (e) {
      // A collapse may have deleted rows before it threw: the lists on screen read them again.
      if (sameAccount(generation)) {
        await Promise.all([store().fetchVerses(), store().fetchMasteredVerses()]);
        saveSnapshot(generation);
      }
      throw e;
    }
    const { kept, changed } = aligned;
    if (!sameAccount(generation)) return;
    if (changed || translation !== cached) {
      await Promise.all([store().fetchVerses(), store().fetchMasteredVerses()]);
      saveSnapshot(generation);
    }
    if (!sameAccount(generation)) return;
    await tellKeptVerses(kept, translation);
  }
  if (launch && libraryOk && sameAccount(generation)) {
    requestIdleCallback(() => {
      if (sameAccount(generation)) preloadVerseText(store().verses, false);
    });
  }
  if (failure) throw failure;
}

/**
 * Device settings (color mode, cached translation, Hide verses, review interval, sorts), read once
 * at module load so the first frame has them; app/_layout.tsx holds the splash until it's done.
 * Account starts wait for it instead of reading again.
 */
async function readSettings() {
  try {
    const [savedColorMode, savedBibleVersion, savedReviewMax, savedMasteredSort, savedInProgressSort, savedHideVerseText, savedLibraryView] = await Promise.all([
      AsyncStorage.getItem(COLOR_MODE_KEY),
      AsyncStorage.getItem(BIBLE_VERSION_KEY),
      AsyncStorage.getItem(REVIEW_MAX_INTERVAL_DAYS_KEY),
      getMasteredSort(),
      getInProgressSort(),
      AsyncStorage.getItem(HIDE_VERSE_TEXT_KEY),
      AsyncStorage.getItem(LIBRARY_VIEW_KEY),
    ]);

    const updates: Partial<AppState> = {};
    if (savedColorMode && ['light', 'dark', 'system'].includes(savedColorMode)) {
      updates.colorMode = savedColorMode as ColorMode;
    }
    if (savedHideVerseText === 'true') updates.hideVerseText = true;
    if (savedLibraryView === 'grid' || savedLibraryView === 'list') updates.libraryView = savedLibraryView;
    if (isBibleVersion(savedBibleVersion)) {
      updates.bibleVersion = savedBibleVersion;
    }
    if (savedReviewMax) {
      const parsed = parseInt(savedReviewMax, 10);
      if (Number.isFinite(parsed) && parsed >= MIN_USER_MAX_INTERVAL_DAYS && parsed <= MAX_USER_MAX_INTERVAL_DAYS) {
        updates.reviewMaxIntervalDays = parsed;
      }
    }
    if (savedMasteredSort) {
      updates.masteredSort = savedMasteredSort;
    }
    if (savedInProgressSort) {
      updates.inProgressSort = savedInProgressSort;
    }
    if (Object.keys(updates).length > 0) {
      useAppStore.setState(updates);
    }
  } catch (e) {
    console.error('[STORE] Failed to load settings:', e);
  }
}

// The snapshot paint for one account start.
let localRead: { generation: number; userId: string; done: Promise<void> } | null = null;
// The lists a snapshot painted. A server read that lands over them replaces them, as if they were
// still the lists it started from (the read may start before the paint).
let painted: { collections?: Collection[]; verses?: SavedVerse[]; masteredVerses?: SavedVerse[] } | null = null;

async function readLocal(generation: number, userId: string) {
  const get = useAppStore.getState;
  try {
    const [, savedLibrary] = await Promise.all([
      settingsRead,
      AsyncStorage.getItem(snapshotKey(userId)).catch(() => null),
    ]);
    if (!sameAccount(generation)) return;
    const library = parseSnapshot(savedLibrary, Date.now());
    if (savedLibrary && !library) {
      AsyncStorage.removeItem(snapshotKey(userId)).catch((e) => console.error('[STORE] Failed to remove an old snapshot:', e));
    }
    if (!library) return;
    // A frame later, so a library load started alongside has its requests out before the list renders.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!sameAccount(generation) || get().hydrated) return;
    // A list the server's reads already applied stays.
    const paint = snapshotState(library);
    if (applied.has('collections')) delete paint.collections;
    if (applied.has('verses')) delete paint.verses;
    if (applied.has('mastered')) delete paint.masteredVerses;
    if (applied.has('shared')) delete paint.sharedCollections;
    useAppStore.setState(paint);
    painted = {
      collections: paint.collections && get().collections,
      verses: paint.verses && get().verses,
      masteredVerses: paint.masteredVerses && get().masteredVerses,
    };
    perfMark('snapshot');
  } catch (e) {
    console.error('[STORE] Failed to read the saved library:', e);
  }
}

// ============ VERSE TEXT PRELOAD ============

const PRELOAD_CONCURRENCY = 3;

type PreloadRun = { generation: number; queue: SavedVerse[]; active: number; stopped: boolean };
let preloadRun: PreloadRun | null = null;

/**
 * Warms verse text into the session cache through `warmVerseText`, a few at a time, so cards and
 * Setup show it at once. Each read waits while a read someone is waiting on is in flight. `first` puts these ahead of what's queued. One run per account: it stops
 * on an account change, on Hide verses, and on the first daily-limit answer, so warming never
 * spends the rest of the day's reads.
 */
function preloadVerseText(verses: SavedVerse[], first: boolean) {
  if (!preloadRun || !sameAccount(preloadRun.generation)) {
    preloadRun = { generation: accountGeneration, queue: [], active: 0, stopped: false };
  }
  const run = preloadRun;
  const { hideVerseText } = useAppStore.getState();
  if (run.stopped || hideVerseText) return;
  const picked = pickPreload(verses, { hideVerseText });
  run.queue = first ? [...picked, ...run.queue] : [...run.queue, ...picked];
  while (run.active < PRELOAD_CONCURRENCY && run.queue.length > 0) {
    run.active++;
    void drainPreload(run);
  }
}

async function drainPreload(run: PreloadRun) {
  for (let verse = run.queue.shift(); verse; verse = run.queue.shift()) {
    try {
      await whenForegroundIdle();
      if (!sameAccount(run.generation)) break;
      await warmVerseText(verse);
    } catch (e) {
      if (e instanceof DailyLimitError) run.stopped = true;
    }
    if (run.stopped || !sameAccount(run.generation) || useAppStore.getState().hideVerseText) {
      run.queue = [];
      break;
    }
  }
  run.active--;
}

// ============ SHARED COLLECTIONS ============

function sharedIdOf(collectionId: string): string | undefined {
  return useAppStore.getState().collections.find((c) => c.id === collectionId)?.sharedId;
}

function sharedRole(sharedId: string): SharedRole {
  const role = useAppStore.getState().sharedCollections[sharedId]?.role;
  if (!role) throw new Error("This shared collection hasn't loaded. Pull to refresh.");
  return role;
}

// Makes the user's copy match the group; true when the server changed something.
async function syncSharedCopy(sharedId: string): Promise<boolean> {
  const { data, error } = await db.rpc('sync_shared_collection', {
    p_shared: sharedId,
    p_version: useAppStore.getState().bibleVersion,
  });
  if (error) throw error;
  return data[0]?.changed ?? false;
}

// After a change to the group's verses or members, the grid follows if this device has it open.
async function refetchLoadedProgress(sharedId: string) {
  if (useAppStore.getState().sharedProgress[sharedId]) await useAppStore.getState().fetchSharedProgress(sharedId);
}

// The groups this account was in at the last fetch, per account on this device, so a group that
// is gone by the next fetch gets one notice. Owned groups only go by the owner's own delete.
type KnownGroup = { id: string; name: string; owned: boolean };
const knownGroupsKey = (userId: string) => `shared_known_groups:${userId}`;
let knownGroupsQueue: Promise<unknown> = Promise.resolve();

function withKnownGroups(userId: string, work: (known: KnownGroup[] | null) => Promise<KnownGroup[]>) {
  const next = knownGroupsQueue.then(async () => {
    const raw = await AsyncStorage.getItem(knownGroupsKey(userId));
    const groups = await work(raw ? JSON.parse(raw) : null);
    await AsyncStorage.setItem(knownGroupsKey(userId), JSON.stringify(groups));
  });
  knownGroupsQueue = next.catch(() => {});
  return next;
}

// A member's copy stays active when the owner deleted the group, and is soft-deleted when they were removed.
async function noticeDepartedGroups(userId: string, current: KnownGroup[], generation: number) {
  await withKnownGroups(userId, async (known) => {
    const gone = (known ?? []).filter((g) => !g.owned && !current.some((c) => c.id === g.id));
    if (gone.length === 0) return current;
    const { data, error } = await db.from('user_collections').select('client_id')
      .in('client_id', gone.map((g) => `shared-${g.id}`)).is('deleted_at', null);
    if (error) throw error;
    const kept = new Set(data.map((row) => row.client_id));
    if (sameAccount(generation)) {
      showErrorToast(gone.map((g) => kept.has(`shared-${g.id}`)
        ? `${g.name} is now your own copy.`
        : `You were removed from ${g.name}.`).join('\n'));
    }
    return current;
  });
}

function sameReference(a: Pick<SavedVerse, 'book' | 'chapter' | 'verseStart' | 'verseEnd'>, b: typeof a) {
  return a.book === b.book && a.chapter === b.chapter && a.verseStart === b.verseStart && a.verseEnd === b.verseEnd;
}

// Owners and editors add to the group's reference list; sync then makes their own copy match.
async function addSharedVerse(
  sharedId: string,
  collectionId: string,
  verse: Pick<SavedVerse, 'book' | 'chapter' | 'verseStart' | 'verseEnd'>,
): Promise<SavedVerse> {
  if (!canEditShared(sharedRole(sharedId))) throw new Error('Only the owner and editors can add verses here.');
  const { error } = await db.from('shared_collection_verses').insert({
    shared_collection_id: sharedId,
    book: verse.book,
    chapter: verse.chapter,
    verse_start: verse.verseStart,
    verse_end: verse.verseEnd,
  });
  // Already a reference (another editor added it): sync still links the copy.
  if (error && error.code !== '23505') throw error;
  const store = useAppStore.getState;
  const changed = await syncSharedCopy(sharedId);
  await Promise.all([
    changed && Promise.all([store().fetchCollections(), store().fetchVerses(), store().fetchSharedCollections()]),
    refetchLoadedProgress(sharedId),
  ]);
  const find = () => store().verses.find((v) => v.collectionId === collectionId && sameReference(v, verse));
  // Sync linked nothing new (the copy already held it): the verse may still be missing here.
  if (!changed && !find()) await store().fetchVerses();
  const added = find();
  if (!added) throw new Error('Failed to add verse to collection');
  return added;
}

// ============ STORE ============

export const useAppStore = create<AppState>((set, get) => ({
  // Initial state
  collections: [],
  verses: [],
  masteredVerses: [],
  curatedSaverCounts: {},
  sharedCollections: {},
  sharedProgress: {},
  colorMode: 'system',
  hideVerseText: false,
  libraryView: null,
  bibleVersion: 'ESV',
  displayName: null,
  firstName: null,
  lastName: null,
  reviewMaxIntervalDays: DEFAULT_MAX_INTERVAL_DAYS,
  // Mastered defaults to due-first (review-aware default). Overwritten
  // by hydrate() if AsyncStorage has a saved value. In Progress and
  // user collections default to 'recent'.
  masteredSort: 'due-first',
  inProgressSort: DEFAULT_SORT,
  hydrated: false,
  hydratedFrom: null,
  synced: false,
  profileLoaded: false,
  welcomeSeen: false,
  lastSessionAt: null,
  collectionsLoading: true,
  collectionOrderSaving: false,
  versesLoading: true,
  masteredLoading: true,
  error: null,

  // ============ FETCH ACTIONS ============

  fetchCuratedSaverCounts: async (signal) => {
    const generation = accountGeneration;
    const request = ++saverReadGeneration;
    try {
      const session = await getCollectionWriteSession(generation);
      if (!session || signal?.aborted) return false;
      const counts = await readCollectionSavers(supabase, session, signal);
      const current = await getCollectionWriteSession(generation);
      if (signal?.aborted || request !== saverReadGeneration
        || !sameAccount(generation) || current?.user.id !== session.user.id) return false;
      set({ curatedSaverCounts: counts });
      return true;
    } catch {
      return false;
    }
  },

  fetchCollections: async () => {
    if (get().collectionOrderSaving) return true;
    const generation = accountGeneration;
    const previousCollections = get().collections;
    set({ collectionsLoading: true });
    try {
      const { data, error } = await supabase
        .from('user_collections')
        .select('*')
        .is('deleted_at', null)
        .order('position', { ascending: true, nullsFirst: false })
        .order('created_at', { ascending: true })
        .order('client_id', { ascending: true });

      if (!sameAccount(generation)) return false;
      if (error) {
        console.error('[STORE] Failed to fetch collections:', error);
        // Keep existing state, set error
        set({ collectionsLoading: false, error: 'Failed to load collections' });
        return false;
      }

      const collections = withPinned(data.map(parseCollectionRow));
      set((state) => {
        // An older refresh must not replace a collection write made during the request.
        if (state.collections !== previousCollections && state.collections !== painted?.collections) {
          return { collectionsLoading: false, error: null };
        }
        applied.add('collections');
        return { collections, collectionsLoading: false, error: null };
      });
      return true;
    } catch (e) {
      if (!sameAccount(generation)) return false;
      console.error('[STORE] Collection fetch error:', e);
      // Keep existing state, set error
      set({ collectionsLoading: false, error: 'Failed to load collections' });
      return false;
    }
  },

  fetchVerses: async () => {
    const generation = accountGeneration;
    const previousVerses = get().verses;
    set({ versesLoading: true });
    try {
      // Query via junction table - returns verse for each collection it's in
      const { data, error } = await supabase
        .from('verse_collections')
        .select(`
          added_at,
          user_collections!inner(client_id),
          user_verses!inner(*)
        `)
        .is('user_verses.deleted_at', null)
        .order('added_at', { ascending: false })
        .overrideTypes<(VerseMembershipRow & { user_collections: { client_id: string } })[], { merge: false }>();

      if (!sameAccount(generation)) return false;
      if (error) {
        console.error('[STORE] Failed to fetch verses:', error);
        // Keep existing state, set error
        set({ versesLoading: false, error: 'Failed to load verses' });
        return false;
      }

      // Map junction rows to SavedVerse (one entry per collection membership)
      const verses = data.map((vc) =>
        parseVerseMembership(vc.user_verses, vc.user_collections.client_id, vc.added_at)
      );

      set((state) => {
        if (state.verses !== previousVerses && state.verses !== painted?.verses) return { versesLoading: false, error: null };
        applied.add('verses');
        return { verses: withoutPendingDeletes(verses), versesLoading: false, error: null };
      });
      return true;
    } catch (e) {
      if (!sameAccount(generation)) return false;
      console.error('[STORE] Verse fetch error:', e);
      // Keep existing state, set error
      set({ versesLoading: false, error: 'Failed to load verses' });
      return false;
    }
  },

  fetchMasteredVerses: async () => {
    const generation = accountGeneration;
    const previousMastered = get().masteredVerses;
    set({ masteredLoading: true });
    try {
      // Fetch mastered verses directly from DB - NO deleted_at filter
      // This includes soft-deleted verses so they stay in Mastered list
      const { data, error } = await supabase
        .from('user_verses')
        .select('*')
        .eq('progress->hard->completed', true)
        .order('updated_at', { ascending: false });

      if (!sameAccount(generation)) return false;
      if (error) {
        console.error('[STORE] Failed to fetch mastered verses:', error);
        set({ masteredLoading: false });
        return false;
      }

      // Two translations of one verse can both be mastered. List the better one.
      const shown = new Set(onePerReference(data.map(toRecord), get().bibleVersion).map(({ id }) => id));
      const masteredVerses: SavedVerse[] = data.filter((v) => shown.has(v.id)).map((v) => ({
        id: v.client_id,
        collectionId: MASTERED_COLLECTION_ID,
        book: v.book,
        chapter: v.chapter,
        verseStart: v.verse_start,
        verseEnd: v.verse_end,
        version: v.version as BibleVersion,
        createdAt: new Date(v.created_at).getTime(),
        progress: parseProgress(v.progress),
        ...parseVerseRowExtras(v),
      }));

      set((state) => {
        // A mastery saved during the read is newer than it.
        if (state.masteredVerses !== previousMastered && state.masteredVerses !== painted?.masteredVerses) {
          return { masteredLoading: false };
        }
        applied.add('mastered');
        return { masteredVerses, masteredLoading: false };
      });
      return true;
    } catch (e) {
      if (!sameAccount(generation)) return false;
      console.error('[STORE] Mastered verses fetch error:', e);
      set({ masteredLoading: false });
      return false;
    }
  },

  fetchSharedCollections: async () => {
    const generation = accountGeneration;
    try {
      const userId = accountUserId ?? await getCurrentUserId();
      const [groups, mine, status] = await Promise.all([
        db.from('shared_collections').select('id, name'),
        db.from('shared_collection_members').select('shared_collection_id, role').eq('user_id', userId),
        db.rpc('get_shared_status'),
      ]);
      if (!sameAccount(generation)) return false;
      if (groups.error) throw groups.error;
      if (mine.error) throw mine.error;
      if (status.error) throw status.error;

      const roles = new Map(mine.data.map((m) => [m.shared_collection_id, m.role]));
      const counts = new Map(status.data.map((row) => [row.shared_id, row]));
      // Library cards name the owner. `profiles` is private to each user, so a joined group's owner
      // comes from its member list, one read per joined group (20 at most); a failed read keeps the
      // name already shown, so a refetch never blanks it.
      const ownerNames = new Map(await Promise.all(groups.data
        .filter((group) => roles.get(group.id) !== 'owner' && counts.has(group.id))
        .map(async (group) => [group.id, await getSharedMembers(group.id)
          .then((members) => members.find((m) => m.role === 'owner')?.displayName ?? null, () => null)] as const)));
      if (!sameAccount(generation)) return false;
      const sharedCollections: Record<string, SharedCollectionInfo> = {};
      for (const group of groups.data) {
        const role = roles.get(group.id);
        const count = counts.get(group.id);
        if (!isSharedRole(role) || !count) continue;
        sharedCollections[group.id] = {
          id: group.id,
          ownerName: ownerNames.get(group.id) ?? get().sharedCollections[group.id]?.ownerName ?? null,
          name: group.name,
          role,
          memberCount: count.member_count,
          verseCount: count.verse_count,
          masteredSquares: count.mastered_squares,
          engravedSquares: count.engraved_squares,
        };
      }
      set({ sharedCollections });
      applied.add('shared');
      const current = Object.values(sharedCollections).map((g) => ({ id: g.id, name: g.name, owned: g.role === 'owner' }));
      void noticeDepartedGroups(userId, current, generation)
        .catch((e) => console.error('[STORE] Failed to check for removed shared collections:', e));
      return true;
    } catch (e) {
      if (!sameAccount(generation)) return false;
      console.error('[STORE] Failed to fetch shared collections:', e);
      return false;
    }
  },

  hydrate: async (userId) => {
    perfMark('hydrate');
    const generation = accountGeneration;
    accountUserId = userId;
    await settingsRead;
    if (!sameAccount(generation)) return;
    // The library requests go out first; the saved library paints while they're in flight.
    accountLoad = queueTranslationWork(() => loadAccount(generation, userId, true)).catch(reportSyncFailure(generation));
    void get().paintSnapshot(userId);
    await accountLoad;
  },

  // The account's snapshot, if nothing is painted yet. A launch that painted provisionally
  // (lib/auth/account.ts) shares the read with the hydrate after it.
  paintSnapshot: (userId) => {
    const generation = accountGeneration;
    if (localRead?.generation !== generation || localRead.userId !== userId) {
      localRead = { generation, userId, done: readLocal(generation, userId) };
    }
    return localRead.done;
  },

  showOffline: async (userId) => {
    const generation = accountGeneration;
    await get().paintSnapshot(userId);
    if (!sameAccount(generation) || accountUserId || get().hydrated) return;
    set({ hydrated: true, collectionsLoading: false, versesLoading: false, masteredLoading: false });
    showErrorToast('Some data failed to load. Pull to refresh.');
  },

  refresh: async () => {
    set({ error: null });
    const generation = accountGeneration;
    const load = queueTranslationWork(async () => loadAccount(generation, accountUserId ?? await getCurrentUserId(), false))
      .catch(reportSyncFailure(generation));
    accountLoad = load;
    await Promise.all([load, get().fetchCuratedSaverCounts()]);
  },

  whenSynced: async () => {
    if (get().synced) return true;
    const generation = accountGeneration;
    // No account started: signed out, or a saved library painted while the session restores.
    if (!accountUserId) return false;
    await accountLoad;
    if (!sameAccount(generation)) return false;
    if (get().synced) return true;
    await get().refresh();
    return sameAccount(generation) && get().synced;
  },

  preloadVerseText: (verses) => preloadVerseText(verses, true),

  markSessionSaved: () => set({ lastSessionAt: Date.now() }),

  clearError: () => {
    set({ error: null });
  },

  // ============ SETTINGS ACTIONS ============

  setColorMode: async (mode: ColorMode) => {
    set({ colorMode: mode });
    try {
      await AsyncStorage.setItem(COLOR_MODE_KEY, mode);
    } catch (e) {
      console.error('[STORE] Failed to save colorMode:', e);
    }
  },

  setHideVerseText: async (hide: boolean) => {
    set({ hideVerseText: hide });
    try {
      await AsyncStorage.setItem(HIDE_VERSE_TEXT_KEY, String(hide));
    } catch (e) {
      console.error('[STORE] Failed to save hideVerseText:', e);
    }
  },

  setLibraryView: async (view: LibraryView) => {
    set({ libraryView: view });
    try {
      await AsyncStorage.setItem(LIBRARY_VIEW_KEY, view);
    } catch (e) {
      console.error('[STORE] Failed to save libraryView:', e);
    }
  },

  // The account translation: saved to the profile, then every verse moves to it.
  setBibleVersion: async (version: BibleVersion) => {
    const previous = get().bibleVersion;
    if (version === previous) return;
    const generation = accountGeneration;
    set({ bibleVersion: version });
    requestedTranslation = version;

    let saved = false;
    try {
      const kept = await queueTranslationWork(async () => {
        // A later choice replaced this one before it ran.
        if (!sameAccount(generation) || requestedTranslation !== version) return [];
        const session = await getCollectionWriteSession(generation);
        if (!session) return [];
        const userId = session.user.id;
        const { error } = await supabase.from('profiles').upsert({ user_id: userId, translation: version })
          .setHeader('Authorization', `Bearer ${session.access_token}`);
        if (error) throw error;
        saved = true;
        requestedTranslation = null;
        setFor(generation, { bibleVersion: version });

        await AsyncStorage.setItem(BIBLE_VERSION_KEY, version).catch((e) => {
          console.error('[STORE] Failed to cache bibleVersion:', e);
        });
        return (await alignVerses(userId, version)).kept;
      });
      if (!sameAccount(generation)) return;
      await Promise.all([get().fetchVerses(), get().fetchMasteredVerses()]);
      saveSnapshot(generation);
      if (!sameAccount(generation)) return;
      await tellKeptVerses(kept, version);
    } catch (e) {
      console.error('[STORE] Failed to change translation:', e);
      if (!sameAccount(generation)) return;
      if (saved) {
        // The profile is right; the next hydrate or pull to refresh moves the rest.
        showErrorToast("Some verses didn't switch translation. Pull to refresh to try again.");
      } else {
        if (requestedTranslation === version) requestedTranslation = null;
        if (get().bibleVersion === version) set({ bibleVersion: previous });
        showErrorToast("Couldn't change your translation. Try again.");
      }
    }
  },

  setName: async (first: string, last: string) => {
    const previous = { displayName: get().displayName, firstName: get().firstName, lastName: get().lastName };
    const firstName = first.trim();
    const lastName = last.trim() || null;
    if (firstName === previous.firstName && lastName === previous.lastName) return;
    const next = { displayName: composeDisplayName(firstName, lastName), firstName, lastName };
    const generation = accountGeneration;
    set(next);
    try {
      const session = await getCollectionWriteSession(generation);
      if (!session) return;
      const { error } = await supabase.from('profiles').upsert({
        user_id: session.user.id, display_name: next.displayName, first_name: firstName, last_name: lastName,
      }).setHeader('Authorization', `Bearer ${session.access_token}`);
      if (error) throw error;
      saveSnapshot(generation);
    } catch (e) {
      console.error('[STORE] Failed to save name:', e);
      if (!sameAccount(generation)) return;
      if (get().firstName === firstName && get().lastName === lastName) set(previous);
      showErrorToast("Couldn't save your name. Try again.");
    }
  },

  setReviewMaxIntervalDays: async (days: number) => {
    const clamped = Math.min(
      MAX_USER_MAX_INTERVAL_DAYS,
      Math.max(MIN_USER_MAX_INTERVAL_DAYS, Math.round(days)),
    );
    set({ reviewMaxIntervalDays: clamped });
    try {
      await AsyncStorage.setItem(REVIEW_MAX_INTERVAL_DAYS_KEY, String(clamped));
    } catch (e) {
      console.error('[STORE] Failed to save reviewMaxIntervalDays:', e);
    }
  },

  // ============ COLLECTION ACTIONS ============

  addCollection: async (name, iconKey) => {
    const generation = accountGeneration;
    const session = await getCollectionWriteSession(generation);
    if (!session) throw new Error('Your account changed.');
    const clientId = `collection-${Date.now()}`;
    const createdAt = new Date();

    const { error } = await supabase.from('user_collections').insert({
      user_id: session.user.id,
      client_id: clientId,
      name,
      is_default: false,
      ...(iconKey ? { icon_key: iconKey } : {}),
      created_at: createdAt.toISOString(),
    }).setHeader('Authorization', `Bearer ${session.access_token}`);

    if (error) {
      console.error('[STORE] Failed to create collection:', error);
      throw new Error('Failed to create collection');
    }

    const newCollection: Collection = {
      id: clientId,
      name,
      isDefault: false,
      iconKey,
      createdAt: createdAt.getTime(),
    };

    setFor(generation, (state) => ({
      collections: [...state.collections, newCollection],
    }));
    saveSnapshot(generation);

    return newCollection;
  },

  importCuratedCollection: async (catalogId) => {
    const catalog = CURATED_COLLECTIONS.find(({ id }) => id === catalogId);
    if (!catalog) throw new Error('Collection not found.');
    const generation = accountGeneration;
    await requireSynced();
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    const version = get().bibleVersion;

    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) throw new Error('Your account changed.');

    await validateCollectionPassages(catalog.passages, version, fetchVerse);
    const current = await getCollectionWriteSession(generation);
    if (current?.user.id !== session.user.id || !sameAccount(generation)) {
      throw new Error('Your account changed.');
    }
    const { collectionId, row } = await importCollection(supabase, current, catalogId, version, () => {
      if (sameAccount(generation)) void get().fetchCuratedSaverCounts();
    });
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    if (!row) return { collectionId, loaded: false };

    const collection = parseCollectionRow(row);
    const verses = row.verse_collections.map(({ user_verses, added_at }) =>
      parseVerseMembership(user_verses, collection.id, added_at),
    );
    set((state) => ({
      collections: state.collections.some(({ id }) => id === collection.id)
        ? state.collections.map((current) => current.id === collection.id ? collection : current)
        : [...state.collections, collection],
      verses: [...verses, ...state.verses.filter(({ collectionId: id }) => id !== collection.id)],
    }));
    saveSnapshot(generation);
    return { collectionId, loaded: true };
  },

  setCollectionIcon: async (id, iconKey) => {
    const generation = accountGeneration;
    const collection = get().collections.find((item) => item.id === id);
    if (!collection || collection.isDefault || collection.isVirtual) {
      throw new Error('This collection’s icon cannot be changed.');
    }

    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) throw new Error('Your account changed.');
    // Members' copies follow on their next sync.
    if (collection.sharedId) {
      if (sharedRole(collection.sharedId) !== 'owner') throw new Error('Only the owner can change this icon.');
      const { data: group, error: groupError } = await db.from('shared_collections')
        .update({ icon_key: iconKey }).eq('id', collection.sharedId).select('id');
      if (groupError || group.length !== 1) throw new Error('Could not save the collection icon. Try again.');
    }
    const { data, error } = await supabase
      .from('user_collections')
      .update({ icon_key: iconKey })
      .eq('user_id', session.user.id)
      .eq('client_id', id)
      .eq('is_default', false)
      .is('deleted_at', null)
      .setHeader('Authorization', `Bearer ${session.access_token}`)
      .select('icon_key')
      .single();

    if (!sameAccount(generation)) throw new Error('Your account changed.');
    if (error || !data) throw new Error('Could not save the collection icon. Try again.');
    set((state) => ({
      collections: state.collections.map((current) => current.id === id ? { ...current, iconKey } : current),
    }));
    saveSnapshot(generation);
  },

  renameCollection: async (id, name) => {
    const generation = accountGeneration;
    const trimmed = name.trim();
    const collection = get().collections.find((c) => c.id === id);
    if (!trimmed || !collection || collection.isDefault || collection.isVirtual) {
      throw new Error('Cannot rename this collection');
    }

    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) return;
    // Members' copies follow on their next sync.
    if (collection.sharedId) {
      if (sharedRole(collection.sharedId) !== 'owner') throw new Error('Only the owner can rename this collection.');
      const { data: group, error: groupError } = await db.from('shared_collections')
        .update({ name: trimmed }).eq('id', collection.sharedId).select('id');
      if (groupError) throw groupError;
      if (group.length !== 1) throw new Error('Could not rename this collection.');
    }
    const { data, error } = await supabase.from('user_collections')
      .update({ name: trimmed })
      .eq('user_id', session.user.id)
      .eq('client_id', id)
      .eq('is_default', false)
      .is('deleted_at', null)
      .select('name')
      .single()
      .setHeader('Authorization', `Bearer ${session.access_token}`);
    if (!sameAccount(generation)) return;
    if (error) throw error;

    set((state) => ({
      collections: state.collections.map((c) => c.id === id ? { ...c, name: data.name } : c),
    }));
    saveSnapshot(generation);
  },

  reorderCollections: async (ids) => {
    if (get().collectionOrderSaving) return;
    const generation = accountGeneration;
    const previous = get().collections;
    const custom = previous.filter((c) => !c.isDefault && !c.isVirtual);
    const byId = new Map(custom.map((c) => [c.id, c]));
    const ordered = ids.flatMap((id) => byId.get(id) ?? []);
    if (ordered.length !== custom.length || ordered.length !== ids.length || new Set(ids).size !== ids.length) {
      throw new Error('Collection list changed');
    }

    const collections = [...previous.filter((c) => c.isDefault || c.isVirtual), ...ordered];
    return confirming(generation, async () => {
      set({ collections, collectionOrderSaving: true });
      try {
        const session = await getCollectionWriteSession(generation);
        if (!session || !sameAccount(generation)) return;
        const { error } = await supabase.rpc('reorder_collections', { collection_ids: ids })
          .setHeader('Authorization', `Bearer ${session.access_token}`);
        if (!sameAccount(generation)) return;
        if (error) throw error;
      } catch (error) {
        if (!sameAccount(generation)) return;
        set((state) => ({
          collections: state.collections === collections ? previous : state.collections,
          collectionOrderSaving: false,
        }));
        await get().fetchCollections();
        if (sameAccount(generation)) throw error;
        return;
      }
      set({ collectionOrderSaving: false });
    });
  },

  deleteCollection: async (id: string) => {
    if (id === DEFAULT_COLLECTION_ID) return;

    // A member's delete is leave.
    const sharedId = sharedIdOf(id);
    if (sharedId && collectionRemoval(sharedId, sharedRole(sharedId)) === 'leave') {
      await get().leaveSharedCollection(sharedId);
      return;
    }

    // One transaction on the server: an owner's group dissolves first (every member keeps their
    // copy, docs/features/shared-collections.md#dissolve), then every verse leaves, held-elsewhere
    // verses stay, and the collection goes; or nothing changes
    // (supabase/migrations/*_delete_collection*.sql).
    const generation = accountGeneration;
    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) return;
    const { error } = await supabase.rpc('delete_collection', { collection_client_id: id })
      .setHeader('Authorization', `Bearer ${session.access_token}`);
    if (!sameAccount(generation)) return;
    if (error) {
      console.error('[STORE] Failed to delete collection:', error);
      throw error;
    }

    // Mastered verses held nowhere else stay on the Mastered list (soft-deleted).
    set((state) => ({
      collections: state.collections.filter((c) => c.id !== id),
      verses: state.verses.filter((v) => v.collectionId !== id),
      ...(sharedId && {
        sharedCollections: Object.fromEntries(Object.entries(state.sharedCollections).filter(([key]) => key !== sharedId)),
        sharedProgress: Object.fromEntries(Object.entries(state.sharedProgress).filter(([key]) => key !== sharedId)),
      }),
    }));
    saveSnapshot(generation);
  },

  setCollectionSort: async (collectionId: string, sort: SortOption) => {
    // Route by ID literal — virtual collection objects in `collections`
    // never carry a sortPreference field.
    if (collectionId === MASTERED_COLLECTION_ID) {
      set({ masteredSort: sort });
      try {
        await persistMasteredSort(sort);
      } catch (e) {
        console.error('[STORE] Failed to persist mastered sort:', e);
      }
      return;
    }
    if (collectionId === IN_PROGRESS_COLLECTION_ID) {
      set({ inProgressSort: sort });
      try {
        await persistInProgressSort(sort);
      } catch (e) {
        console.error('[STORE] Failed to persist in-progress sort:', e);
      }
      return;
    }

    // Real user collection — optimistic Zustand update, then DB write.
    const previousSort = get().collections.find((c) => c.id === collectionId)?.sortPreference;
    const generation = accountGeneration;
    await confirming(generation, async () => {
      set((state) => ({
        collections: state.collections.map((c) =>
          c.id === collectionId ? { ...c, sortPreference: sort } : c,
        ),
      }));
      try {
        await updateCollectionSort(collectionId, sort);
      } catch (e) {
        console.error('[STORE] Failed to persist collection sort:', e);
        // Only this collection's sort goes back; anything else changed meanwhile stays.
        setFor(generation, (state) => ({
          collections: state.collections.map((c) => c.id === collectionId ? { ...c, sortPreference: previousSort } : c),
        }));
        showErrorToast("Couldn't save sort preference.");
      }
    });
  },

  // ============ SHARED COLLECTION ACTIONS ============

  shareCollection: async (collectionId) => {
    const generation = accountGeneration;
    await requireSynced();
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    const { data, error } = await db.rpc('share_collection', { p_collection_client_id: collectionId });
    if (error) throw error;
    const row = data[0];
    if (!row) throw new Error('Could not share this collection.');
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    set((state) => ({
      collections: state.collections.map((c) => c.id === collectionId ? { ...c, sharedId: row.shared_id } : c),
    }));
    await get().fetchSharedCollections();
    return { sharedId: row.shared_id, code: row.code };
  },

  // Deletes the group: its codes die, members keep a personal copy, and the owner's copy is a
  // plain collection again.
  stopSharing: async (sharedId) => {
    const generation = accountGeneration;
    if (sharedRole(sharedId) !== 'owner') throw new Error('Only the owner can stop sharing.');
    const { data: group, error } = await db.from('shared_collections').delete().eq('id', sharedId).select('id');
    if (error) throw error;
    if (group.length !== 1) throw new Error('Could not stop sharing this collection.');
    setFor(generation, (state) => ({
      collections: state.collections.map((c) => c.sharedId === sharedId ? { ...c, sharedId: undefined } : c),
      sharedCollections: Object.fromEntries(Object.entries(state.sharedCollections).filter(([key]) => key !== sharedId)),
      sharedProgress: Object.fromEntries(Object.entries(state.sharedProgress).filter(([key]) => key !== sharedId)),
    }));
    saveSnapshot(generation);
  },

  mintInvite: async (sharedId) => {
    const { data, error } = await db.rpc('mint_invite', { p_shared: sharedId });
    if (error) throw error;
    if (!data[0]) throw new Error('Could not make a new link.');
    return { code: data[0].code, expiresAt: data[0].expires_at };
  },

  // Returns the joined collection's client_id. Joining twice only syncs.
  joinSharedCollection: async (code) => {
    const generation = accountGeneration;
    await requireSynced();
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    const { data, error } = await db.rpc('join_shared_collection', {
      p_code: normalizeInviteCode(code),
      p_version: get().bibleVersion,
    });
    if (error) throw error;
    // What the group's screen needs, in one wave; mastered verses load behind.
    await Promise.all([get().fetchCollections(), get().fetchVerses(), get().fetchSharedCollections()]);
    saveSnapshot(generation);
    void get().fetchMasteredVerses().then(() => saveSnapshot(generation));
    return data;
  },

  // Never throws: a failure is kept on the entry for the screen's retry.
  fetchSharedProgress: async (sharedId) => {
    const generation = accountGeneration;
    try {
      const [members, progress, references] = await Promise.all([
        getSharedMembers(sharedId),
        db.rpc('get_shared_progress', { p_shared: sharedId }),
        db.from('shared_collection_verses').select('book, chapter, verse_start, verse_end')
          .eq('shared_collection_id', sharedId).order('added_at'),
      ]);
      if (!sameAccount(generation)) return false;
      if (progress.error) throw progress.error;
      if (references.error) throw references.error;
      const entry: SharedProgress = {
        members,
        references: references.data.map((r) => ({ book: r.book, chapter: r.chapter, verseStart: r.verse_start, verseEnd: r.verse_end })),
        cells: progress.data.map((c) => ({
          userId: c.user_id,
          book: c.book,
          chapter: c.chapter,
          verseStart: c.verse_start,
          verseEnd: c.verse_end,
          practiced: c.practiced,
          mastered: c.mastered,
          engraved: c.engraved,
        })),
        fetchedAt: Date.now(),
        failed: false,
      };
      set((state) => ({ sharedProgress: { ...state.sharedProgress, [sharedId]: entry } }));
      return true;
    } catch (e) {
      if (!sameAccount(generation)) return false;
      console.error('[STORE] Failed to fetch shared progress:', e);
      set((state) => {
        const prior = state.sharedProgress[sharedId] ?? { members: [], references: [], cells: [], fetchedAt: 0, failed: true };
        return { sharedProgress: { ...state.sharedProgress, [sharedId]: { ...prior, failed: true } } };
      });
      return false;
    }
  },

  // Opening a shared collection: bring the copy up to date, then read the grid, the group row (a
  // role the owner changed since the last refresh) and the user's own copies. A failed sync throws
  // after the reads, unless they show the membership gone: then the departed-group notice is the
  // message and it returns false. A failed grid read shows on the entry.
  openSharedCollection: async (sharedId, { pull = false } = {}) => {
    const generation = accountGeneration;
    let failure: unknown = null;
    try {
      // The sync inserts the group's new references in the account translation.
      await requireSynced();
      await syncSharedCopy(sharedId);
    } catch (e) {
      failure = e;
    }
    if (!sameAccount(generation)) return false;
    // One wave after the sync, changed or not: the server applies a removed reference, a removal or
    // a dissolve to this copy without the sync. A pull reads the mastered list too. After a failed
    // sync the membership may be gone, so the grid waits for the reload to say.
    await Promise.all([
      failure ? null : get().fetchSharedProgress(sharedId),
      get().fetchCollections(), get().fetchVerses(), get().fetchSharedCollections(),
      pull && get().fetchMasteredVerses(),
    ]);
    if (!sameAccount(generation)) return false;
    saveSnapshot(generation);
    if (!get().collections.some((c) => c.sharedId === sharedId)) {
      setFor(generation, (state) => ({
        sharedProgress: Object.fromEntries(Object.entries(state.sharedProgress).filter(([key]) => key !== sharedId)),
      }));
      return false;
    }
    if (failure) {
      await get().fetchSharedProgress(sharedId);
      throw failure;
    }
    return true;
  },

  leaveSharedCollection: async (sharedId) => {
    const generation = accountGeneration;
    const userId = await getCurrentUserId();
    const { error } = await supabase.rpc('leave_shared_collection', { p_shared: sharedId });
    if (!sameAccount(generation)) return;
    if (error) throw error;
    await withKnownGroups(userId, async (known) => (known ?? []).filter((g) => g.id !== sharedId))
      .catch((e) => console.error('[STORE] Failed to forget a left shared collection:', e));
    if (!sameAccount(generation)) return;
    const gone = new Set(get().collections.filter((c) => c.sharedId === sharedId).map((c) => c.id));
    set((state) => ({
      collections: state.collections.filter((c) => !gone.has(c.id)),
      verses: state.verses.filter((v) => !gone.has(v.collectionId)),
      sharedCollections: Object.fromEntries(Object.entries(state.sharedCollections).filter(([key]) => key !== sharedId)),
      sharedProgress: Object.fromEntries(Object.entries(state.sharedProgress).filter(([key]) => key !== sharedId)),
    }));
    // The server applied the delete rule; a verse may now be soft-deleted or gone.
    await Promise.all([get().fetchVerses(), get().fetchMasteredVerses()]);
    saveSnapshot(generation);
  },

  removeSharedMember: async (sharedId, userId) => {
    const { error } = await supabase.rpc('remove_shared_member', { p_shared: sharedId, p_user: userId });
    if (error) throw error;
    await Promise.all([get().fetchSharedCollections(), refetchLoadedProgress(sharedId)]);
  },

  setSharedMemberRole: async (sharedId, userId, role) => {
    const { data, error } = await db.from('shared_collection_members')
      .update({ role })
      .eq('shared_collection_id', sharedId)
      .eq('user_id', userId)
      .select('role');
    if (error) throw error;
    if (data.length !== 1) throw new Error('Only the owner can change roles.');
    await refetchLoadedProgress(sharedId);
  },

  // ============ VERSE ACTIONS ============

  copyVerseToCollection: async (verseId, collectionId) => {
    // A shared collection holds the group's references: the copy adds one, and sync links the verse.
    // Only a shared copy inserts a row in the translation, so only it waits for the profile (rule 3).
    // A personal copy links the existing row (supabase/migrations/*_collection_management.sql).
    const generation = accountGeneration;
    const sharedId = sharedIdOf(collectionId);
    if (sharedId) {
      await requireSynced();
      if (!sameAccount(generation)) return;
      const verse = get().verses.find((v) => v.id === verseId);
      if (!verse) throw new Error('Failed to copy verse');
      await addSharedVerse(sharedId, collectionId, verse);
      saveSnapshot(generation);
      return;
    }
    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) return;
    const { data, error } = await supabase.rpc('copy_verse_to_collection', {
      verse_client_id: verseId,
      collection_client_id: collectionId,
    }).select('added_at,user_verses!inner(*)').single()
      .setHeader('Authorization', `Bearer ${session.access_token}`)
      .overrideTypes<VerseMembershipRow, { merge: false }>();
    if (!sameAccount(generation)) return;
    if (error) throw error;

    const copy = parseVerseMembership(data.user_verses, collectionId, data.added_at);
    set((state) => state.verses.some((v) => v.id === verseId && v.collectionId === collectionId)
      ? state
      : { verses: [copy, ...state.verses] }
    );
    saveSnapshot(generation);
  },

  addVerse: async (verse, collectionId) => {
    const generation = accountGeneration;
    // The translation it's added in comes from the server's profile, not a saved library's paint.
    await requireSynced();
    const sharedId = sharedIdOf(collectionId);
    if (sharedId) {
      const added = await addSharedVerse(sharedId, collectionId, verse);
      saveSnapshot(generation);
      return added;
    }
    // One transaction on the server (supabase/migrations/*_add_verse.sql): My Verses is made on
    // first use, an unknown collection is an error, and the reference's held or best removed row
    // is reused and linked; or nothing changes.
    const session = await getCollectionWriteSession(generation);
    if (!session || !sameAccount(generation)) throw new Error('Your account changed.');
    const { data: row, error } = await db.rpc('add_verse', {
      p_book: verse.book,
      p_chapter: verse.chapter,
      p_verse_start: verse.verseStart,
      p_verse_end: verse.verseEnd,
      p_version: get().bibleVersion,
      p_collection_client_id: collectionId,
      p_keep_restored_version: mayBeMissing(verse),
    }).setHeader('Authorization', `Bearer ${session.access_token}`);
    if (!sameAccount(generation)) throw new Error('Your account changed.');
    if (error) {
      console.error('[STORE] Failed to add verse:', error);
      throw error;
    }

    const resultVerse = parseVerseMembership(row, collectionId, new Date().toISOString());
    const clientId = resultVerse.id;

    // Adding a verse the collection already holds keeps the one card it has.
    const isThisMembership = (v: SavedVerse) => v.id === clientId && v.collectionId === collectionId;
    set((state) => state.verses.some(isThisMembership)
      ? state
      : { verses: [resultVerse, ...state.verses] });
    saveSnapshot(generation);

    return get().verses.find(isThisMembership) ?? resultVerse;
  },

  deleteVerse: async (id: string, collectionId: string): Promise<{ wasMastered: boolean }> => {
    const generation = accountGeneration;
    // Get verse info
    const verse = get().verses.find((v) => v.id === id);
    const isMastered = verse?.progress?.hard?.completed === true;

    // Rule 2: while the server hasn't answered, every read leaves this entry out. Success keeps it
    // gone; failure puts back only it, where it was. Rule 1: neither touches another account.
    const removing = (v: SavedVerse) => v.id === id && v.collectionId === collectionId;
    const key = entryKey({ id, collectionId });
    const at = get().verses.findIndex(removing);
    const removed = get().verses.filter(removing);
    const settle = (deleted: boolean) => {
      if (!sameAccount(generation)) return;
      pendingVerseDeletes.delete(key);
      setFor(generation, (state) => {
        if (deleted) return { verses: state.verses.filter((v) => !removing(v)) };
        if (state.verses.some(removing)) return {};
        const verses = state.verses.slice();
        verses.splice(Math.min(at, verses.length), 0, ...removed);
        return { verses };
      });
    };

    return confirming(generation, async () => {
      // Optimistic update - remove from local state immediately
      pendingVerseDeletes.add(key);
      set((state) => ({
        verses: state.verses.filter((v) => !removing(v)),
        // Don't remove from masteredVerses - mastery is permanent
      }));

      // Shared: the reference leaves the group, and a trigger applies the same rule to every
      // member's copy, this one included (docs/features/shared-collections.md#sync).
      const sharedId = sharedIdOf(collectionId);
      if (sharedId) {
        try {
          if (!verse) throw new Error('Verse not found');
          const { data, error } = await db.from('shared_collection_verses').delete()
            .eq('shared_collection_id', sharedId)
            .eq('book', verse.book)
            .eq('chapter', verse.chapter)
            .eq('verse_start', verse.verseStart)
            .eq('verse_end', verse.verseEnd)
            .select('book');
          if (error) throw error;
          if (data.length === 0) throw new Error('Only the owner and editors can remove verses here.');
        } catch (error) {
          settle(false);
          throw error;
        }
        settle(true);
        await Promise.all([
          get().fetchVerses(), get().fetchMasteredVerses(), get().fetchSharedCollections(), refetchLoadedProgress(sharedId),
        ]);
        saveSnapshot(generation);
        return { wasMastered: isMastered };
      }

      // One transaction on the server: the verse leaves, and if no other collection holds it, it is
      // soft-deleted when mastered and deleted otherwise (supabase/migrations/*_delete_verse.sql).
      const { error } = await supabase.rpc('delete_verse', { verse_client_id: id, collection_client_id: collectionId });
      settle(!error);
      if (error) {
        console.error('[STORE] Failed to delete verse:', error);
        throw new Error('Failed to delete verse');
      }
      return { wasMastered: isMastered };
    });
  },

  updateVerseProgress: async (id, difficulty, accuracy, fullSession = false) => {
    // A soft-deleted-but-mastered verse is in `masteredVerses` only, and
    // the setup screen and study session reach it through findVerse too.
    const verse = findVerse(get(), id);
    if (!verse) return;
    const generation = accountGeneration;
    const isQualifyingReview = difficulty === 'hard' && accuracy >= 90 && fullSession;
    const nowIso = new Date().toISOString();

    // The session's result on top of `base`. Null when nothing but the practice time changes.
    const next = (base: VerseProgress): VerseProgress | null => {
      const currentBest = base[difficulty]?.bestAccuracy;
      const isNewBest = currentBest === null || accuracy > currentBest;
      if (!isNewBest && !isQualifyingReview) return null;
      const progress = { ...base };
      if (isNewBest) {
        progress[difficulty] = { bestAccuracy: accuracy, completed: accuracy >= 90 };
      }
      if (isQualifyingReview) {
        progress.engraved = computeNextSrState(
          progress.engraved ?? DEFAULT_PROGRESS.engraved!,
          accuracy,
          difficulty,
          fullSession,
          new Date(),
          get().reviewMaxIntervalDays,
        );
      }
      return progress;
    };

    // The save lands only on the row it was computed from (save_verse_progress): another device's
    // newer progress, or a snapshot's stale copy, is refused, and the result is recomputed once
    // from the row the server hands back. An unknown base is refused the same way.
    let base: { progress: VerseProgress; updatedAt?: string } = verse;
    for (let attempt = 0; attempt < 2; attempt++) {
      const progress = next(base.progress);
      // Untyped client: the generated types make the nullable arguments required strings.
      const { data, error } = await supabase.rpc('save_verse_progress', {
        p_client_id: id,
        p_expected_updated_at: base.updatedAt ?? null,
        p_progress: progress,
        p_last_practiced_at: nowIso,
      });
      // Another account now: this result, and any retry, belong to the one that left.
      if (!sameAccount(generation)) return;
      const row: ProgressGuardRow | undefined = data?.[0];
      if (error || !row) {
        console.error('[STORE] Failed to update progress:', error ?? 'verse not found');
        throw new Error('Failed to save progress');
      }
      if (!row.applied) {
        base = { progress: parseProgress(row.progress), updatedAt: row.updated_at };
        continue;
      }

      const newProgress = progress ?? base.progress;
      const saved = { progress: newProgress, lastPracticedAt: nowIso, updatedAt: row.updated_at };
      const mastered = newProgress.hard?.completed === true;
      // Every entry for this verse (junction-row shape: a verse in N collections has N entries).
      set((state) => ({
        lastSessionAt: Date.now(),
        verses: state.verses.map((v) => v.id === id ? { ...v, ...saved } : v),
        masteredVerses: !mastered
          // Reset elsewhere: the server's row (the retry's base) is no longer mastered.
          ? state.masteredVerses.filter((v) => v.id !== id)
          : !state.masteredVerses.some((v) => v.id === id)
            ? [{ ...verse, ...saved, collectionId: MASTERED_COLLECTION_ID }, ...state.masteredVerses]
            : state.masteredVerses.map((v) => v.id === id ? { ...v, ...saved } : v),
      }));
      saveSnapshot(generation);

      // A shared card's emblem reads `get_shared_status`, so a square that just turned mastered or
      // engraved refetches it.
      const justBecameMastered = mastered && !base.progress.hard?.completed;
      const engravedNow = newProgress.engraved?.completed === true && base.progress.engraved?.completed !== true;
      if ((justBecameMastered || engravedNow) && inSharedCollection(get(), id)) await get().fetchSharedCollections();
      return;
    }
    console.error('[STORE] Progress changed again during the save:', id);
    throw new Error('Failed to save progress');
  },

  resetVerseProgress: async (id: string) => {
    const generation = accountGeneration;
    return confirming(generation, async () => {
      // Check if verse was mastered before reset
      const verse = get().verses.find((v) => v.id === id);
      const wasMastered = verse?.progress?.hard?.completed === true;

      // Save for rollback: only this verse's entries, as they were.
      const previousEntries = new Map(get().verses.filter((v) => v.id === id).map((v) => [v.collectionId, v]));
      const previousMastered = get().masteredVerses.find((v) => v.id === id);

      // Optimistic update — also clear lastPracticedAt so the reset verse
      // drops to the bottom of the "Recent" sort.
      set((state) => ({
        verses: state.verses.map((v) =>
          v.id === id ? { ...v, progress: DEFAULT_PROGRESS, lastPracticedAt: undefined } : v
        ),
        // Remove from mastered if it was mastered
        masteredVerses: wasMastered
          ? state.masteredVerses.filter((v) => v.id !== id)
          : state.masteredVerses,
      }));

      try {
        // Update on server
        const { error } = await supabase
          .from('user_verses')
          .update({ progress: DEFAULT_PROGRESS, last_practiced_at: null })
          .eq('client_id', id);

        if (error) {
          console.error('[STORE] Failed to reset progress:', error);
          throw new Error('Failed to reset progress');
        }
      } catch (error) {
        // Rollback on failure: only entries still showing this reset, and never one deleted since
        // (rule 2: a pending delete stays out, a finished one is already gone from the list).
        setFor(generation, (state) => ({
          verses: state.verses.map((v) => {
            const before = v.id === id && v.progress === DEFAULT_PROGRESS && previousEntries.get(v.collectionId);
            return before ? { ...v, progress: before.progress, lastPracticedAt: before.lastPracticedAt } : v;
          }),
          masteredVerses: wasMastered && previousMastered && !state.masteredVerses.some((v) => v.id === id)
            ? [...state.masteredVerses, previousMastered]
            : state.masteredVerses,
        }));
        throw error;
      }
      // A mastered square went back to Open: the shared card's emblem may no longer hold.
      if (wasMastered && sameAccount(generation) && inSharedCollection(get(), id)) await get().fetchSharedCollections();
    });
  },

  setVerseStudyPrefs: (id, chunkSize, difficulty, mode) => {
    // No-op when unchanged: the setup screen saves on every edit and
    // on session start, and a redundant set() would swap the verse's
    // object identity — re-rendering every subscriber (visible as a
    // flicker on the setup screen mid-navigation) for nothing.
    const existing = findVerse(get(), id);
    if (!existing || (existing.lastChunkSize === chunkSize && existing.lastDifficulty === difficulty && existing.lastMode === mode)) {
      return;
    }

    // Optimistic update on every entry for this verse (junction-row
    // shape: a verse in N collections has N entries in `verses[]`).
    // Fire-and-forget preference write — no rollback; a lost write
    // just means the setup screen falls back to defaults next open.
    set((state) => ({
      verses: state.verses.map((v) =>
        v.id === id ? { ...v, lastChunkSize: chunkSize, lastDifficulty: difficulty, lastMode: mode } : v,
      ),
      masteredVerses: state.masteredVerses.map((v) =>
        v.id === id ? { ...v, lastChunkSize: chunkSize, lastDifficulty: difficulty, lastMode: mode } : v,
      ),
    }));
    void updateVerseStudyPrefs(id, chunkSize, difficulty, mode);
  },

  // ============ RESET ============

  clear: () => {
    accountGeneration++;
    accountUserId = null;
    accountLoad = Promise.resolve();
    applied = new Set();
    localRead = null;
    painted = null;
    pendingWrites = 0;
    pendingVerseDeletes = new Set();
    requestedTranslation = null;
    set({
      collections: [],
      verses: [],
      masteredVerses: [],
      curatedSaverCounts: {},
      sharedCollections: {},
      sharedProgress: {},
      displayName: null,
      firstName: null,
      lastName: null,
      // Device prefs (colorMode, hideVerseText, libraryView, reviewMaxIntervalDays, masteredSort,
      // inProgressSort) and the cached account translation (bibleVersion,
      // replaced from the next account's profile on hydrate) are preserved
      // across sign-out by virtue of being absent from this set call —
      // Zustand keeps unspecified keys. AsyncStorage copies are never touched here.

      hydrated: false,
      hydratedFrom: null,
      synced: false,
      profileLoaded: false,
      welcomeSeen: false,
      lastSessionAt: null,
      collectionsLoading: true,
      collectionOrderSaving: false,
      versesLoading: true,
      masteredLoading: true,
      error: null,
    });
  },
}));

/** Settled once the device settings are applied; never rejects. */
export const settingsRead = readSettings();

// ============ SELECTORS ============

import { useMemo } from 'react';
import { useShallow } from 'zustand/shallow';

export const useCollections = () => useAppStore((state) => state.collections);
export const useVerses = () => useAppStore((state) => state.verses);
export const useHydrated = () => useAppStore((state) => state.hydrated);
export const useSynced = () => useAppStore((state) => state.synced);

/**
 * For a decision a saved library could get wrong (what a delete loses, whether to ask for a name):
 * waits for the server's library, and says so when it can't be read.
 */
export async function librarySynced(): Promise<boolean> {
  if (await useAppStore.getState().whenSynced()) return true;
  showErrorToast("Couldn't load your library. Check your connection and try again.");
  return false;
}
export const useCuratedSaverCount = (catalogId: string) => useAppStore((state) => state.curatedSaverCounts[catalogId]);

/**
 * Sort preference for a given collection. Routes by ID literal because
 * virtual-collection objects in `collections` never carry a
 * `sortPreference` field — fetchCollections inserts the
 * frozen MASTERED_COLLECTION / IN_PROGRESS_COLLECTION constants.
 */
export function useCollectionSort(collectionId: string): SortOption {
  return useAppStore((state) => {
    if (collectionId === MASTERED_COLLECTION_ID) return state.masteredSort;
    if (collectionId === IN_PROGRESS_COLLECTION_ID) return state.inProgressSort;
    const collection = state.collections.find((c) => c.id === collectionId);
    return collection?.sortPreference ?? DEFAULT_SORT;
  });
}

export function useVersesByCollection(collectionId: string) {
  const verses = useAppStore(useShallow((state) => state.verses));
  return useMemo(
    () => verses.filter((v) => v.collectionId === collectionId),
    [verses, collectionId]
  );
}

/** One verse by id, including a mastered verse removed from every collection (it's in `masteredVerses` only). */
export function findVerse(state: Pick<AppState, 'verses' | 'masteredVerses'>, id: string): SavedVerse | undefined {
  return state.verses.find((v) => v.id === id) ?? state.masteredVerses.find((v) => v.id === id);
}

export function useVerse(id: string) {
  return useAppStore((state) => findVerse(state, id));
}

export function useCollection(id: string) {
  const collections = useAppStore(useShallow((state) => state.collections));
  return useMemo(
    () => collections.find((c) => c.id === id),
    [collections, id]
  );
}

/** The shared collection a local collection is a copy of, or undefined for a personal one. */
export function useSharedCollection(collectionId: string): SharedCollectionInfo | undefined {
  return useAppStore((state) => {
    const sharedId = state.collections.find((c) => c.id === collectionId)?.sharedId;
    return sharedId ? state.sharedCollections[sharedId] : undefined;
  });
}

/** The owner's display name for a shared collection (yours when you own it), or null. */
export function useSharedOwnerName(collectionId: string): string | null {
  return useAppStore((state) => {
    const sharedId = state.collections.find((c) => c.id === collectionId)?.sharedId;
    const shared = sharedId ? state.sharedCollections[sharedId] : undefined;
    if (!shared) return null;
    return shared.role === 'owner' ? state.displayName : shared.ownerName;
  });
}

/** Real collections the user may add verses to: personal ones, and shared ones they own or edit. */
export function useAddableCollections() {
  const collections = useAppStore(useShallow((state) => state.collections));
  const shared = useAppStore((state) => state.sharedCollections);
  return useMemo(() => collections.filter((c) => !c.isVirtual
    && (!c.sharedId || canEditShared(shared[c.sharedId]?.role))), [collections, shared]);
}

/**
 * Verses that deleting or leaving this collection would lose now: not mastered and in no other
 * collection (the delete rule in docs/features/library.md#deleting-a-verse).
 */
export function versesLostWith(collectionId: string): number {
  const { verses } = useAppStore.getState();
  const elsewhere = new Set(verses.filter((v) => v.collectionId !== collectionId).map((v) => v.id));
  return verses.filter((v) => v.collectionId === collectionId && !elsewhere.has(v.id) && !v.progress.hard.completed).length;
}

/**
 * Get all mastered verses (hard mode completed with ≥90% accuracy)
 * Includes soft-deleted verses - mastery is permanent
 */
export function useMasteredVerses() {
  return useAppStore((state) => state.masteredVerses);
}

export function useMasteredVerseCount() {
  return useAppStore((state) => state.masteredVerses.length);
}

/**
 * Internal: predicate matching the In Progress definition. Lenient — any
 * non-null bestAccuracy on any difficulty AND not yet mastered on Hard.
 * Used by both the In Progress virtual collection and the Insights count
 * so the two can never drift.
 *
 * SQL parity: the in-progress notification source mirrors this predicate
 * server-side at supabase/functions/send-notifications/sources/in-progress.ts
 * (`loadInProgressVerses`). If you change this predicate, change there too —
 * otherwise users will get nudged about verses the in-app collection
 * doesn't show, or vice versa.
 */
function isInProgressVerse(v: SavedVerse): boolean {
  return !v.progress.hard?.completed && hasPracticed(v.progress);
}

/**
 * Get unique In Progress verses (any progress on any difficulty, not yet
 * mastered on Hard). Deduped by verse id.
 */
export function useInProgressVerses() {
  const verses = useAppStore(useShallow((state) => state.verses));
  return useMemo(() => {
    const seen = new Set<string>();
    const result: SavedVerse[] = [];
    for (const v of verses) {
      if (seen.has(v.id)) continue;
      if (!isInProgressVerse(v)) continue;
      seen.add(v.id);
      result.push(v);
    }
    return result;
  }, [verses]);
}

export function useInProgressVerseCount() {
  const inProgress = useInProgressVerses();
  return inProgress.length;
}

/**
 * Counts of due verses by virtual collection. Only Mastered has an SR
 * schedule; In Progress verses are pre-mastery and cannot be "due".
 *
 * Pass a live-ticking `now` (e.g. from `useReviewNow`) to keep the count
 * fresh as verses transition from Locked → Due without a manual refresh.
 */
export function useDueCounts(now?: Date) {
  const masteredVerses = useAppStore(useShallow((state) => state.masteredVerses));
  const nowMs = now ? now.getTime() : Date.now();
  return useMemo(() => {
    let mastered = 0;
    const seen = new Set<string>();
    const at = new Date(nowMs);
    for (const v of masteredVerses) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      if (isDueForReview(v, at)) mastered += 1;
    }
    return { mastered };
  }, [masteredVerses, nowMs]);
}

/**
 * Get insights stats: mastered count and in-progress count.
 *
 * In Progress count is sourced from the same `isInProgressVerse` predicate
 * as `useInProgressVerses`, so the Library In Progress collection count
 * and the Insights "Verses in progress" count are guaranteed equal.
 */
export function useInsightsStats() {
  const verses = useAppStore(useShallow((state) => state.verses));
  const masteredVerses = useAppStore(useShallow((state) => state.masteredVerses));

  return useMemo(() => {
    const versesMastered = masteredVerses.length;
    const seen = new Set<string>();
    for (const v of verses) {
      if (seen.has(v.id)) continue;
      if (!isInProgressVerse(v)) continue;
      seen.add(v.id);
    }
    return {
      versesMastered,
      inProgress: seen.size,
    };
  }, [verses, masteredVerses]);
}

/**
 * Get most memorized books (books with most mastered verses)
 */
export function useMostMemorizedBooks() {
  const masteredVerses = useAppStore(useShallow((state) => state.masteredVerses));

  return useMemo(() => {
    const bookCounts: Record<string, number> = {};

    // Count mastered verses per book (deduplicate by ID first)
    const seenIds = new Set<string>();
    masteredVerses.forEach((v) => {
      if (seenIds.has(v.id)) return;
      seenIds.add(v.id);
      bookCounts[v.book] = (bookCounts[v.book] || 0) + 1;
    });

    return Object.entries(bookCounts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
  }, [masteredVerses]);
}
