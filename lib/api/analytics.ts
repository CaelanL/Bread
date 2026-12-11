/**
 * Analytics API
 *
 * Functions for logging and querying session attempt data.
 */

import { sessionUserId, supabase } from './client';
import type { Difficulty } from '@/lib/storage';
import { useAppStore } from '@/lib/store';

export interface SessionAttemptData {
  book: string;
  chapter: number;
  verseStart: number;
  verseEnd: number;
  version: string;
  difficulty: Difficulty;
  chunkSize: number;
  accuracy: number;
  recordingDurationMs?: number;
  wordCount?: number;
  /** Typed sessions only; a voice row leaves both unset, as old clients do. */
  mode?: 'typing';
  typingDurationMs?: number;
}

/**
 * Log a completed session attempt
 */
export async function logSessionAttempt(data: SessionAttemptData): Promise<void> {
  const userId = await sessionUserId();
  if (!userId) {
    console.error('[ANALYTICS] Not authenticated, skipping attempt log');
    return;
  }

  const { error } = await supabase.from('session_attempts').insert({
    user_id: userId,
    book: data.book,
    chapter: data.chapter,
    verse_start: data.verseStart,
    verse_end: data.verseEnd,
    version: data.version,
    difficulty: data.difficulty,
    chunk_size: data.chunkSize,
    accuracy: data.accuracy,
    recording_duration_ms: data.recordingDurationMs,
    word_count: data.wordCount,
    ...(data.mode && { mode: data.mode, typing_duration_ms: data.typingDurationMs }),
  });

  if (error) {
    console.error('[ANALYTICS] Failed to log session attempt:', error);
    return;
  }
  // Home's streak counts these rows, so it reloads once this one is in, not only after the progress save.
  useAppStore.getState().markSessionSaved();
}

/**
 * Get current practice streak (consecutive days with at least one attempt)
 * Returns 0 if no attempts or streak broken, null if it couldn't be read
 * Uses SQL function for scalability - no need to fetch all rows
 */
export async function getCurrentStreak(): Promise<number | null> {
  const userId = await sessionUserId();
  if (!userId) return 0;

  // Get timezone offset in minutes (e.g., -300 for EST)
  const tzOffsetMin = new Date().getTimezoneOffset();

  const { data, error } = await supabase.rpc('get_current_streak', {
    p_user_id: userId,
    p_tz_offset_min: tzOffsetMin,
  });

  if (error) {
    console.error('[ANALYTICS] Failed to get current streak:', error);
    return null;
  }

  return data || 0;
}

/**
 * Get total time studied in milliseconds
 * Uses SQL SUM for scalability - no need to fetch all rows
 */
export async function getTotalTimeStudied(): Promise<number> {
  const userId = await sessionUserId();
  if (!userId) return 0;

  const { data, error } = await supabase.rpc('get_total_time_studied', {
    p_user_id: userId,
  });

  if (error) {
    console.error('[ANALYTICS] Failed to get total time studied:', error);
    return 0;
  }

  return data || 0;
}

/**
 * Get average time to master one verse (in ms for ~23 words)
 * Returns null if user doesn't have enough data yet
 */
export async function getAvgTimeToMaster(): Promise<number | null> {
  const userId = await sessionUserId();
  if (!userId) return null;

  const { data, error } = await supabase
    .from('user_stats')
    .select('avg_time_per_word_ms, total_words_mastered')
    .eq('user_id', userId)
    .single();

  if (error || !data || !data.avg_time_per_word_ms) return null;

  // Multiply by 23 to get avg time for one verse (~23 words)
  return data.avg_time_per_word_ms * 23;
}
