import { AppHeader } from '@/components/app-header';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { WAVEFORM_SAMPLES } from '@/components/study/Waveform';
import { VerseCard } from '@/components/study/VerseCard';
import { ResultCard, getScoreColor } from '@/components/study/ResultCard';
import { RecordingBar } from '@/components/study/RecordingBar';
import { SessionFinish } from '@/components/study/SessionFinish';
import { DevTypingClock } from '@/components/study/typing/DevTypingClock'; // dev-readout: remove before merge
import { TYPING_BAR_HEIGHT, TypingBar } from '@/components/study/typing/TypingBar';
import { TypingCard } from '@/components/study/typing/TypingCard';
import { TypingInput } from '@/components/study/typing/TypingInput';
import { CHUNK_SIDEBAR_WIDTH, ChunkSidebar } from '@/components/study/ChunkSidebar';
import { Collapse, listShift } from '@/components/study/setup/collapse-motion';
import { GlassButton } from '@/components/ui/Glass';
import { railFrame } from '@/components/ui/TabRail';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useSessionDemo } from '@/hooks/use-session-demo';
import { useStudySession } from '@/hooks/use-study-session';
import { useTyping } from '@/hooks/use-typing';
import { useWindowClass } from '@/hooks/use-window-class';
import { newReportId, sendGradingReport } from '@/lib/feedback';
import { buildGradingReport } from '@/lib/feedback/grading-report';
import { formatVerseReference } from '@/lib/storage';
import {
  type Chunk,
  type Difficulty,
  type ResultsPageItem,
  type HideMode,
  isResultsPage,
  maskDisplayWords,
} from '@/lib/study-chunks';
import { showErrorToast } from '@/lib/toast';
import {
  LiveStandby,
  startLiveTranscription,
  base64ToUint8Array,
} from '@/lib/transcription/live-session';
import {
  createRecordingControls,
  warmSession,
  type WarmState,
  type PressSource,
  type RecordingState,
} from '@/lib/transcription/recording-controls';
import type { ChunkResult } from '@/lib/transcription/score-recording';
import {
  AudioStudioModule,
  type AudioRecording,
  type RecordingConfig,
  type StartRecordingResult,
} from '@siteed/audio-studio';
import { LegacyEventEmitter, type PermissionResponse } from 'expo-modules-core';
import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  type ListViewToken,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import Animated, {
  Easing,
  interpolate,
  useAnimatedReaction,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { scheduleOnRN } from 'react-native-worklets';

// Recording cap: at 5 minutes the recording auto-submits exactly as if
// the user tapped done, so they still see how far they got.
const MAX_RECORDING_MS = 300_000;

// A wide window (the Recite and Result boards): the cards' band between the title and the controls
// (typing has no controls on the page: its bar sits under the pages, so the band runs nearly to it),
// their widest, and the chunk pages' fade while the chunk sidebar slides (the `Collapse` windows, so the
// pages change width unseen).
const WIDE_CARDS = { top: 80, bottom: 130, typedBottom: 24, side: 32, max: 620 };
const PAGE_FADE = [...Collapse.setupFadeOut, ...Collapse.paneFadeIn];
/** The chunk sidebar's button: inset from the top and left, and the gap under it. */
const SIDEBAR_EDGE = 20;
const SIDEBAR_BUTTON = 44;

interface MicTiming {
  down?: number;
  call?: number;
  resolved?: number;
  firstAudio?: number;
  renders: number;
  // What native held for this tap: none, in-flight or prepared
  warm?: WarmState;
  // The tap asked for mic permission (the first-run prompt, or a read that hadn't settled)
  asked?: boolean;
}

// Dev builds of the patched recorder report ms from the native start call to each step
type NativeRecording = AudioRecording & { breadTimings?: Record<string, number> };

// Recording calls the native module directly, not through the library's
// recorder hook, which re-renders this whole screen as recording starts and
// stops and once a second while it runs. PCM arrives through the screen's
// AudioData listener, so the options carry no callbacks.
// On web the module is a factory for its recorder, as in the library's hook.
const recorderModule = () => (process.env.EXPO_OS === 'web' ? AudioStudioModule({}) : AudioStudioModule);

const RECORDING_OPTIONS: RecordingConfig = {
  sampleRate: 16000,
  channels: 1,
  encoding: 'pcm_16bit',
  // 50ms pieces reach Soniox sooner; the waveform takes two 25ms bars from each
  interval: 50,
  // m4a for the batch-fallback upload (frozen contract); no WAV.
  // 64 kbps, not lower: a rejected encoder setting leaves no m4a at all.
  output: {
    primary: { enabled: false },
    compressed: { enabled: true, format: 'aac', bitrate: 64000 },
  },
  // With Bread's native patch, stop leaves the session active for the next chunk
  keepSessionActive: true,
  // An AirPods disconnect pauses capture, and the attempt ends as interrupted
  deviceDisconnectionBehavior: 'pause',
  ios: {
    audioSession: {
      category: 'PlayAndRecord',
      mode: 'Default',
      categoryOptions: ['DefaultToSpeaker', 'AllowBluetooth'],
    },
  },
};

// A full-screen modal takes the screen under it out of the window, so the app's root safe-area
// provider stops hearing about rotations and folds. This one measures the session itself.
export default function StudySessionScreen() {
  return (
    <SafeAreaProvider>
      <StudySession />
    </SafeAreaProvider>
  );
}

function StudySession() {
  const { id, difficulty, chunkSize: chunkSizeParam, demo, mode: modeParam } = useLocalSearchParams<{
    id: string;
    difficulty: Difficulty;
    chunkSize: string;
    demo?: string;
    mode?: string;
  }>();
  const chunkSize = parseInt(chunkSizeParam ?? '1', 10);
  const typing = modeParam === 'typing';
  const colorScheme = useColorScheme();
  const colors = Colors[colorScheme ?? 'light'];
  const isDark = colorScheme === 'dark';
  const { width: screenWidth } = useWindowDimensions();
  const wide = useWindowClass() === 'wide';
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();

  // Session state hook
  const session = useStudySession({
    verseId: id ?? '',
    difficulty: difficulty ?? 'easy',
    chunkSize,
    mode: typing ? 'typing' : 'voice',
  });
  const { currentIndex, setCurrentIndex } = session;
  const typed = useTyping({
    enabled: typing,
    chunks: session.chunks,
    currentIndex,
    completedChunks: session.completedChunks,
    getPeekedChunks: session.getPeekedChunks,
    submitTyped: session.submitTyped,
  });
  const cancelTyped = typed.cancel;

  const [recordingState, setRecordingState] = useState<RecordingState>({ phase: 'idle' });
  // A typed attempt counts as a take: it hides Retry and Next, and locks the sidebar.
  const reviewState = typing ? typed.reviewState : recordingState;
  // Results already reported. A new recording is a new result, so it can be reported again.
  const [reportedResults, setReportedResults] = useState<ReadonlySet<ChunkResult>>(new Set());
  // One report id per result, kept across retries, so a lost answer can't save it twice.
  const reportIds = useRef(new WeakMap<ChunkResult, string>());
  // Read at open so a tap with permission granted goes straight to native start.
  // The first-run prompt still comes from requestPermissionsAsync on the tap.
  const micPermissionRef = useRef(false);
  const [recorder] = useState(() => createRecordingControls(
    setRecordingState,
    warmSession(AudioStudioModule, RECORDING_OPTIONS, () => micPermissionRef.current),
  ));
  const transcribing = recordingState.phase === 'submitting';
  const closingRef = useRef(false);
  // Per-chunk visibility override driven by the header reveal/hide button.
  // Cosmetic only; scoring always uses chunk.text. Absence = mode default.
  const [hideModes, setHideModes] = useState<Map<number, HideMode>>(new Map());

  // Bar levels live in a shared value so the waveform animates on the
  // UI thread without re-rendering this screen (20x/sec while recording)
  const waveformLevels = useSharedValue<number[]>(new Array(WAVEFORM_SAMPLES).fill(0));
  const devDemo = useSessionDemo(session, demo, waveformLevels, typing ? typed : undefined);

  // A wide window: the close button in a rail at the right edge and, with two or more chunks, the chunk
  // sidebar on the left. `chunksHidden` is where the sidebar is heading; the pages take their new width
  // halfway through the slide (`pagesWide`), while they're faded out.
  const rail = railFrame(false, insets);
  const hasSidebar = wide && session.chunks.length > 1;
  const [chunksHidden, setChunksHidden] = useState(devDemo.closed);
  const [pagesWide, setPagesWide] = useState(devDemo.closed);
  const collapse = useSharedValue(devDemo.closed ? 1 : 0);
  const pageWidth = (wide ? screenWidth - rail.width : screenWidth) - (hasSidebar && !pagesWide ? CHUNK_SIDEBAR_WIDTH : 0);
  const toggleChunks = () => {
    const next = !chunksHidden;
    setChunksHidden(next);
    collapse.set(withTiming(next ? 1 : 0, { duration: Collapse.durationMs, easing: Easing.linear }));
  };
  useAnimatedReaction(() => collapse.value > 0.5, (past, before) => {
    if (before !== null && past !== before) scheduleOnRN(setPagesWide, past);
  });
  const sidebarStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -(CHUNK_SIDEBAR_WIDTH + 1) * listShift(collapse.value, reduced) }],
  }));
  const paneStyle = useAnimatedStyle(() => ({
    left: hasSidebar ? CHUNK_SIDEBAR_WIDTH * (1 - listShift(collapse.value, reduced)) : 0,
  }));
  const pagesFade = useAnimatedStyle(() => ({
    opacity: interpolate(chunksHidden ? collapse.value : 1 - collapse.value, PAGE_FADE, [1, 0, 0, 1], 'clamp'),
  }));
  // Typing: the pages and the result bar sit above the keyboard.
  const keyboard = useReanimatedKeyboardAnimation();
  const keyboardPad = useAnimatedStyle(() => ({
    paddingBottom: typing ? Math.max(-keyboard.height.value, insets.bottom) : 0,
  }));
  const headerFade = useAnimatedStyle(() => ({
    opacity: hasSidebar ? listShift(collapse.value, reduced) : 1,
  }));
  // Meter ballistics state: fast attack, slow release (kills ripple)
  const smoothedLevelRef = useRef(0);
  // Dev-only tap-to-capture timing, in ms from touch-down (or from the native
  // call when there was no touch-down, as with VoiceOver), and the screen's
  // renders from touch-down to stop. One line per attempt, logged once stop resolves,
  // with native step timings, audio piece sizes and the m4a's bitrate.
  const micTimingRef = useRef<MicTiming>({ renders: 0 });
  const micAudioRef = useRef({ events: 0, bytes: 0 });
  const stampMic = useCallback((mark: 'down' | 'call' | 'resolved' | 'firstAudio') => {
    if (!__DEV__) return;
    // A new touch or native call starts a fresh attempt's record
    if (mark === 'down') micTimingRef.current = { renders: 0 };
    if (mark === 'call' && micTimingRef.current.call !== undefined) micTimingRef.current = { renders: 0 };
    micTimingRef.current[mark] = performance.now();
  }, []);
  const logMic = useCallback((stopped: Promise<NativeRecording>) => {
    if (!__DEV__) return;
    const { down, call, resolved, firstAudio, renders, warm, asked } = micTimingRef.current;
    micTimingRef.current = { renders: 0 };
    if (call === undefined) return;
    const from = down ?? call;
    const ms = (t?: number) => (t === undefined ? '?' : `${Math.round(t - from)}ms`);
    const line = `[MIC] ${down === undefined ? 'no touch-down, from call' : `down→call ${ms(call)}`} →resolve ${ms(resolved)} →first audio ${ms(firstAudio)} · ${renders} renders · warm at tap: ${warm ?? '?'}${asked ? ' · asked permission' : ''}`;
    stopped.then((recording) => {
      const { events, bytes } = micAudioRef.current;
      const seconds = recording.durationMs / 1000;
      const native = Object.entries(recording.breadTimings ?? {})
        .sort(([, a], [, b]) => a - b)
        .map(([step, t]) => `${step} ${t}`)
        .join(' ');
      const m4a = recording.compression?.size;
      // eslint-disable-next-line no-console -- dev-only measurement
      console.log(`${line} · native ${native || 'n/a'} ms · ${events} pieces, ${Math.round(bytes / Math.max(events, 1))} B each, ${Math.round(bytes / seconds)} B/s · m4a ${m4a === undefined ? '?' : Math.round(m4a / 1000)} KB over ${seconds.toFixed(1)} s`);
    }, () => {});
  }, []);
  useEffect(() => {
    if (__DEV__) micTimingRef.current.renders++;
  });

  // Mint a Soniox key and open a spare socket on open, so a tap streams into
  // an open connection. Closed in the background and on leaving.
  const [live] = useState(() => new LiveStandby());
  useEffect(() => {
    if (typing) return;
    live.warm();
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'background') live.sleep();
      else if (state === 'active') live.warm();
    });
    return () => {
      appState.remove();
      live.dispose();
    };
  }, [live, typing]);

  // Sweeps leftover recordings, then warms the recorder up (patched binaries,
  // permission granted). Released in the background and on leaving.
  useEffect(() => {
    // Typing never touches the mic or the audio session.
    if (typing) return;
    // Dev-only: when the permission read and the warm-up settle, in ms after open
    const openedAt = performance.now();
    let permissionLog = 'not read';
    const since = () => `${Math.round(performance.now() - openedAt)}ms`;
    // On web this read can prompt, so web asks on the tap instead
    const permissionRead = process.env.EXPO_OS === 'web'
      ? Promise.resolve()
      : AudioStudioModule.getPermissionsAsync()
        .then(({ status, granted }: PermissionResponse) => {
          micPermissionRef.current = granted;
          permissionLog = `${status} at ${since()}`;
        })
        .catch(() => {});
    void recorder.open(FileSystem, permissionRead).then((warmUp) => {
      // eslint-disable-next-line no-console -- dev-only measurement
      if (__DEV__) console.log(`[MIC] screen open: permission ${permissionLog} · warm-up ${warmUp} at ${since()}`);
    });
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'background') recorder.sleep();
      else if (state === 'active') recorder.wake();
    });
    return () => {
      appState.remove();
      void recorder.cancel();
      recorder.sleep();
    };
  }, [recorder, typing]);

  // A call, Siri or an AirPods disconnect mid-recording discards the attempt.
  // Native also reports these while idle; interrupt() ignores those.
  useEffect(() => {
    if (typing) return;
    const emitter = new LegacyEventEmitter(AudioStudioModule);
    const subscription = emitter.addListener<{ isPaused?: boolean }>('onRecordingInterrupted', (event) => {
      if (event.isPaused && recorder.interrupt()) showErrorToast('Recording interrupted');
    });
    return () => subscription.remove();
  }, [recorder, typing]);

  const handleSubmit = useCallback(async () => {
    if (!recorder.isRecording()) return;
    if (process.env.EXPO_OS === 'ios') {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    const peekedChunks = session.getPeekedChunks();
    try {
      await recorder.submit((submission) => (
        session.processRecording(submission, peekedChunks.has(submission.index))
      ));
    } catch (error) {
      console.error('Recording submission failed:', error);
      Alert.alert('Error', `Recording failed: ${error}`);
    }
  }, [recorder, session]);

  // The cap submits the latest render's session state, just like the check button.
  const handleSubmitRef = useRef(handleSubmit);
  useEffect(() => {
    handleSubmitRef.current = handleSubmit;
  });

  useEffect(() => {
    if (recordingState.phase !== 'recording') return;
    const timer = setTimeout(() => {
      if (!recorder.isRecording()) return;
      showErrorToast('5 minute limit reached — scoring what you recited.');
      void handleSubmitRef.current();
    }, MAX_RECORDING_MS);
    return () => clearTimeout(timer);
  }, [recorder, recordingState]);

  // Waveform level computed from the PCM chunks directly (RMS → dBFS),
  // instead of the library's analysis events, which would re-render this
  // screen on every event. Two bars per 50ms chunk (25ms windows) go
  // straight into the shared value; no React render at all.
  const computeBarLevel = useCallback((pcm: Uint8Array, start: number, end: number) => {
    let sumSquares = 0;
    let count = 0;
    for (let i = start; i + 1 < end; i += 2) {
      let sample = pcm[i] | (pcm[i + 1] << 8);
      if (sample >= 0x8000) sample -= 0x10000;
      sumSquares += sample * sample;
      count++;
    }
    if (count === 0) return null;
    const rms = Math.sqrt(sumSquares / count) / 32768;
    const dB = 20 * Math.log10(Math.max(rms, 1e-6));
    const minDb = -26;
    const maxDb = -6;
    return Math.max(0, Math.min(1, (dB - minDb) / (maxDb - minDb)));
  }, []);

  // One screen-lifetime listener decodes each PCM chunk once for the
  // waveform and the live feed. It outlives native stop because the
  // recorder's trailing chunk (emitted inside native stop) can be processed
  // after stopRecording resolves — on iOS the resolve is an
  // Immediate-priority task and the chunk is Normal; on Android the chunk
  // hops through the main thread first. The session's 50ms flush grace
  // covers that lag.
  useEffect(() => {
    // Same emitter + event the library's own hook listens on (its
    // addAudioEventListener isn't exported from the package root)
    const emitter = new LegacyEventEmitter(AudioStudioModule);
    const subscription = emitter.addListener<{ encoded?: string }>('AudioData', (event) => {
      if (!event.encoded) return;
      if (__DEV__ && micTimingRef.current.call !== undefined && micTimingRef.current.firstAudio === undefined) {
        stampMic('firstAudio');
      }
      const pcm = base64ToUint8Array(event.encoded);
      if (__DEV__) {
        micAudioRef.current.events++;
        micAudioRef.current.bytes += pcm.length;
      }
      if (recorder.isRecording()) {
        const half = (pcm.length >> 2) << 1; // even byte boundary
        const bars: number[] = [];
        for (let q = 0; q < 2; q++) {
          const start = q * half;
          const end = q === 1 ? pcm.length : half;
          const level = computeBarLevel(pcm, start, end);
          if (level !== null) {
            // Fast attack / slow release: peaks land instantly, but the
            // level decays smoothly instead of flickering bar-to-bar
            const prev = smoothedLevelRef.current;
            const alpha = level > prev ? 0.75 : 0.25;
            const smoothed = prev + alpha * (level - prev);
            smoothedLevelRef.current = smoothed;
            bars.push(smoothed);
          }
        }
        if (bars.length > 0) {
          waveformLevels.value = [...waveformLevels.value.slice(bars.length), ...bars];
        }
      }
      recorder.feedAudio(pcm);
    });
    return () => subscription.remove();
  }, [computeBarLevel, recorder, stampMic, waveformLevels]);

  const handleMicPress = useCallback(async (index: number, isRetry: boolean, source: PressSource) => {
    if (source === 'pressIn') stampMic('down');
    const chunk = session.chunks[index];
    if (!chunk || index !== session.currentIndex || closingRef.current) return;

    const wasActive = recorder.canDiscard();
    const warmAtTap = recorder.warmState();
    try {
      const starting = recorder.start(index, isRetry, {
        hasPermission: () => micPermissionRef.current,
        async requestPermission() {
          if (__DEV__) micTimingRef.current.asked = true;
          const { granted }: PermissionResponse = await AudioStudioModule.requestPermissionsAsync();
          micPermissionRef.current = granted;
          return granted;
        },
        openLive: () => startLiveTranscription(chunk.text, live),
        start() {
          waveformLevels.value = new Array(WAVEFORM_SAMPLES).fill(0);
          smoothedLevelRef.current = 0;
          stampMic('call');
          if (__DEV__) micTimingRef.current.warm = warmAtTap;
          micAudioRef.current = { events: 0, bytes: 0 };
          const started: Promise<StartRecordingResult> = recorderModule().startRecording(RECORDING_OPTIONS);
          if (__DEV__) started.then(() => stampMic('resolved'), () => {});
          return started;
        },
        stop(): Promise<AudioRecording> {
          const stopped: Promise<NativeRecording> = recorderModule().stopRecording();
          logMic(stopped);
          return stopped;
        },
        remove: (uri) => FileSystem.deleteAsync(uri, { idempotent: true }),
      }, source);
      // After the native call has left, and only when this tap began an attempt
      if (process.env.EXPO_OS === 'ios' && !wasActive && recorder.canDiscard()) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      }
      const result = await starting;
      if (result === 'denied') {
        Alert.alert('Permission required', 'Please allow microphone access to record.');
      }
    } catch (error) {
      console.error('Failed to start recording:', error);
      // The usual cause is the mic held by a call or another app; the error doesn't say which.
      Alert.alert("Couldn't start recording", "If you're on a call or another app is using the microphone, close it and try again.");
    }
  }, [live, logMic, recorder, session.chunks, session.currentIndex, stampMic, waveformLevels]);

  const handleCancel = useCallback(() => {
    if (!recorder.canDiscard()) return;
    if (process.env.EXPO_OS === 'ios') {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
    void recorder.cancel();
  }, [recorder]);

  // Reveal/hide button. Easy cycles show → some → all → show (cosmetic).
  // Medium/Hard toggles reveal (show) ↔ original mask; the first reveal
  // taints the chunk (peekChunk) so it scores 0.
  const isEasy = (difficulty ?? 'easy') === 'easy';

  const handleToggleVisibility = useCallback((index: number) => {
    if (recorder.isSubmitting()) return;
    Haptics.selectionAsync();
    setHideModes((prev) => {
      const next = new Map(prev);
      const current = next.get(index);
      if (isEasy) {
        // show (no override) → some → all → show
        if (current === undefined) next.set(index, 'some');
        else if (current === 'some') next.set(index, 'all');
        else next.delete(index);
      } else {
        // Medium/Hard: reveal ↔ original mask
        if (current === 'show') next.delete(index);
        else next.set(index, 'show');
      }
      return next;
    });
    // Medium/Hard: revealing taints the chunk (one-way, sticky).
    if (!isEasy) {
      session.peekChunk(index);
    }
  }, [isEasy, recorder, session]);

  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ListViewToken[] }) => {
      if (viewableItems.length > 0) {
        const index = viewableItems[0].index;
        if (index !== undefined && index !== currentIndex) {
          // Cancel any active recording, or a typed retry not yet begun, when scrolling away
          void recorder.cancel();
          cancelTyped();
          setCurrentIndex(index);
        }
      }
    },
    [recorder, cancelTyped, currentIndex, setCurrentIndex]
  );

  const viewabilityConfig = {
    itemVisiblePercentThreshold: 50,
  };

  const buttonBg = colors.primary;

  const close = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    void recorder.cancel();
    session.saveAndExit();
  };

  // Loading state
  if (session.loading) {
    return (
      <View style={[styles.container, styles.centered, { backgroundColor: colors.background }]}>
        <ActivityIndicator size="large" color={colors.tint} />
      </View>
    );
  }

  if (!session.verse || session.chunks.length === 0) {
    return (
      <View style={[styles.container, { backgroundColor: colors.background }]}>
        <AppHeader leftButton={{ icon: 'xmark', label: 'Close', onPress: session.done }} />
        <View style={[styles.container, styles.centered, styles.loadError]}>
          <Text style={[styles.loadErrorText, { color: colors.text }]}>
            {session.loadError ?? 'Something went wrong'}
          </Text>
        </View>
      </View>
    );
  }

  const renderItem = ({ item, index }: { item: Chunk | ResultsPageItem; index: number }) => {
    // Results page
    if (isResultsPage(item)) {
      return (
        <View style={[styles.chunkContainer, wide && styles.pageWide, { width: pageWidth }]}>
          <SessionFinish
            score={session.finalScore}
            difficulty={difficulty ?? 'easy'}
            reference={formatVerseReference(session.verse!)}
            active={session.showResults && currentIndex === session.chunks.length}
            onDone={session.done}
            onReview={session.viewResults}
            wide={wide}
            typed={typing}
          />
        </View>
      );
    }

    // Regular chunk
    const {
      isCompleted, isRetrying, display, originalDisplay, isRetryResult, isPeeked, canContinue, canRetry,
    } = session.getChunkReview(index, reviewState);

    // Completion wins over the chunk's visibility override, except during Retry.
    const hideMode = hideModes.get(index);
    // Effective display words + revealed flag. Absent override = the
    // chunk's original mask (preserves Medium's seeded 50% / Hard blanks).
    let displayChunk = item;
    let revealed = isCompleted && !isRetrying;
    let memoryPlaceholder = false;
    if (!revealed) {
      if (hideMode === 'show') {
        revealed = true;
      } else if (hideMode === 'some') {
        displayChunk = {
          ...item,
          // Vary the "some" parity per chunk (like medium) so chunks in a
          // session don't all blank the same words — verseNum is stable.
          displayWords: maskDisplayWords(item.displayWords, 'some', session.sessionSeed + item.verseNum),
        };
      } else if (hideMode === 'all') {
        // Easy "all hidden": Hard's recite-from-memory placeholder
        // instead of a wall of underscores.
        memoryPlaceholder = true;
      }
    }
    // Eye toggle lives on the card; hidden once the chunk completes (the card is
    // already revealed there), back during a Retry, which is practice and never rescored.
    const wordsCurrentlyShown = isEasy ? hideMode === undefined : hideMode === 'show';

    // Build verse label
    const verseLabel =
      session.verse!.verseStart === session.verse!.verseEnd
        ? formatVerseReference(session.verse!)
        : item.verseNumEnd
        ? `Verses ${item.verseNum}-${item.verseNumEnd}`
        : `Verse ${item.verseNum}`;

    const cardsSide = Math.max(WIDE_CARDS.side, (pageWidth - WIDE_CARDS.max) / 2);

    // Typing: the card alone. Its result, Retry and Next sit in the bar above the keyboard.
    if (typing) {
      const live = typed.attempt?.index === index ? typed.attempt : undefined;
      const finished = !live && !!display;
      const outcomes = live?.outcomes
        ?? (display ? display.alignment.map((word) => (word.status === 'correct' ? 'right' : 'wrong')) : []);
      return (
        <View style={[styles.chunkContainer, wide && styles.pageWide, { width: pageWidth }]}>
          <View style={[
            styles.cardsArea,
            styles.cardsTop,
            wide && [styles.cardsWide, { top: insets.top + WIDE_CARDS.top, bottom: WIDE_CARDS.typedBottom, left: cardsSide, right: cardsSide }],
          ]}>
            <TypingCard
              chunk={item}
              plan={typed.plans[index]}
              outcomes={outcomes}
              finished={finished}
              difficulty={difficulty ?? 'easy'}
              hideMode={hideMode}
              maskSeed={session.sessionSeed + item.verseNum}
              verseLabel={verseLabel}
              visibilityIcon={wordsCurrentlyShown ? 'eye' : 'eye.slash'}
              onToggleVisibility={finished ? undefined : () => handleToggleVisibility(index)}
              large={wide}
            />
          </View>
        </View>
      );
    }

    return (
      <View style={[styles.chunkContainer, wide && styles.pageWide, { width: pageWidth }]}>
        <View style={[
          styles.cardsArea,
          wide && [styles.cardsWide, { top: insets.top + WIDE_CARDS.top, left: cardsSide, right: cardsSide }],
        ]}>
          {/* Score badge on top of verse card when completed. For a
              peeked chunk, show the real recited score (the scored 0
              lives only in the session total, explained on the card). */}
          {originalDisplay && (() => {
            const badgeScore = originalDisplay.score;
            return (
              <View style={[styles.scoreBadgeRow]}>
                <View style={[styles.scoreBadgeInline, {
                  backgroundColor: `${getScoreColor(badgeScore)}20`,
                }]}>
                  <Text style={[styles.scoreBadgeInlineText, {
                    color: getScoreColor(badgeScore),
                  }]}>
                    Score: {badgeScore}%
                  </Text>
                </View>
              </View>
            );
          })()}

          <VerseCard
            chunk={displayChunk}
            difficulty={difficulty ?? 'easy'}
            verseLabel={verseLabel}
            revealed={revealed}
            revealFast={hideMode === 'show'}
            memoryPlaceholder={memoryPlaceholder}
            visibilityIcon={wordsCurrentlyShown ? 'eye' : 'eye.slash'}
            onToggleVisibility={
              (isCompleted && !isRetrying) || transcribing ? undefined : () => handleToggleVisibility(index)
            }
            large={wide}
            heightShare={wide && !display ? 0.6 : undefined}
          />

          {display && (
            <ResultCard
              score={display.score}
              alignment={display.alignment}
              transcription={display.transcription}
              isRetry={isRetryResult}
              isPeeked={isPeeked}
              reported={reportedResults.has(display)}
              onReport={async (note) => {
                const report = buildGradingReport({
                  verse: session.verse!,
                  chunk: item,
                  difficulty: difficulty ?? 'easy',
                  chunkSize,
                  result: display,
                  shown: isRetryResult ? 'retry' : isPeeked ? 'peeked' : 'scored',
                });
                if (!reportIds.current.has(display)) reportIds.current.set(display, newReportId());
                await sendGradingReport(reportIds.current.get(display)!, report, note);
                setReportedResults((prev) => new Set(prev).add(display));
              }}
            />
          )}
        </View>

        <View style={[styles.controlsContainer, wide && styles.controlsWide]}>
          {/* Kept mounted (hidden) through a Retry take: unmounting the pressed Retry mid-touch loses the next tap (RN 0.88). */}
          {(canContinue || isRetrying) && (
            <View
              pointerEvents={canContinue ? 'auto' : 'none'}
              accessibilityElementsHidden={!canContinue}
              importantForAccessibility={canContinue ? 'auto' : 'no-hide-descendants'}
              style={[styles.controlsRow, !canContinue && styles.hiddenControls]}
            >
              {session.allChunksCompleted && (
                <Pressable
                  style={({ pressed }) => [styles.retryButton, { backgroundColor: colors.text }, pressed && styles.pressedControl]}
                  onPress={session.done}
                  accessibilityLabel="Exit"
                  testID="exit-session-button"
                >
                  <IconSymbol name="rectangle.portrait.and.arrow.right" size={20} color={colors.background} />
                </Pressable>
              )}
              {(canRetry || isRetrying) && (
                <Pressable
                  style={[styles.retryButton, { backgroundColor: colors.cardAlt }]}
                  onPressIn={() => handleMicPress(index, true, 'pressIn')}
                  onPress={() => handleMicPress(index, true, 'press')}
                  accessibilityLabel="Retry"
                  testID="retry-button"
                >
                  <IconSymbol name="arrow.counterclockwise" size={22} color={colors.text} />
                </Pressable>
              )}
              <Pressable
                style={[styles.nextButton, { backgroundColor: buttonBg }]}
                onPress={session.goToNext}
              >
                <Text style={styles.nextButtonText}>
                  {session.allChunksCompleted ? 'See Results' : 'Next'}
                </Text>
                <IconSymbol name="arrow.right" size={20} color={colors.white} />
              </Pressable>
            </View>
          )}
        </View>
      </View>
    );
  };

  const reference = formatVerseReference(session.verse);
  const progress = (
    <View style={[styles.progressContainer, wide && styles.progressWide, { backgroundColor: colors.cardAlt }]}>
      {session.chunks.map((_, index) => (
        <View
          key={index}
          style={[
            styles.progressSegment,
            {
              backgroundColor: session.completedChunks.has(index)
                ? colors.success
                : index === session.currentIndex
                ? buttonBg
                : 'transparent',
            },
          ]}
        />
      ))}
    </View>
  );
  const sidebarLocked = reviewState.phase !== 'idle' && !session.showResults;
  // Typing locks swiping once a chunk's first letter is in, as a take does.
  const swipeLocked = typing ? !!typed.attempt?.outcomes.length : recordingState.phase !== 'idle';

  // One tree for every window class, so a fold or rotation never remounts the list or the mic.
  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      {hasSidebar && (
        <Animated.View
          pointerEvents={chunksHidden ? 'none' : 'auto'}
          accessibilityElementsHidden={chunksHidden}
          importantForAccessibility={chunksHidden ? 'no-hide-descendants' : 'auto'}
          style={[styles.sidebar, { borderRightColor: colors.border }, sidebarStyle]}
        >
          <ChunkSidebar
            top={insets.top + SIDEBAR_EDGE + SIDEBAR_BUTTON + 16}
            reference={reference}
            subtitle={`${(difficulty ?? 'easy')[0].toUpperCase()}${(difficulty ?? 'easy').slice(1)} · ${session.chunks.length} chunks${typing ? ' · Typing' : ''}`}
            rows={session.chunks.map((chunk, index) => {
              const review = session.getChunkReview(index, reviewState);
              return {
                label: chunk.verseNumEnd ? `Verses ${chunk.verseNum}-${chunk.verseNumEnd}` : `Verse ${chunk.verseNum}`,
                text: review.originalDisplay && chunk.text,
                score: review.originalDisplay?.score,
                peeked: review.isCompleted ? review.isPeeked : session.getPeekedChunks().has(index),
              };
            })}
            results={session.allChunksCompleted ? session.finalScore : undefined}
            current={currentIndex}
            disabled={sidebarLocked}
            onSelect={(index) => session.flatListRef.current?.scrollToIndex({ index, animated: true })}
          />
        </Animated.View>
      )}

      <Animated.View style={[styles.container, wide && [styles.pane, { right: rail.width }], paneStyle]}>
        {wide ? (
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden={hasSidebar && !chunksHidden}
            importantForAccessibility={hasSidebar && !chunksHidden ? 'no-hide-descendants' : 'auto'}
            style={[styles.wideHeader, { top: insets.top + 24 }, headerFade]}
          >
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.wideTitle, { color: colors.text }]}>{reference}</Text>
            <View style={{ width: Math.min(WIDE_CARDS.max, pageWidth - 2 * WIDE_CARDS.side) }}>{progress}</View>
          </Animated.View>
        ) : (
          // The outer display's status bar runs down its right edge (insets.right); 0 on every iPhone.
          <View style={{ paddingRight: insets.right }}>
            <AppHeader title={reference} leftButton={{ icon: 'xmark', label: 'Close', onPress: close }} />
            {progress}
          </View>
        )}

        {/* Swipeable Chunks. A new page width remounts the list on its current chunk: a paging list keeps
            its old offset, and the stale offset would read as a swipe to another chunk (cancelling a take).
            The list is always exactly one page wide, even while its pane slides, so iOS never clamps that offset. */}
        <Animated.View style={[styles.container, keyboardPad]}>
        <Animated.View style={[styles.container, pagesFade]}>
          <FlatList
            style={[styles.list, { width: pageWidth }]}
            key={pageWidth}
            ref={session.flatListRef}
            data={session.listData}
            renderItem={renderItem}
            keyExtractor={(item) => item.id}
            horizontal
            pagingEnabled
            showsHorizontalScrollIndicator={false}
            scrollEnabled={!swipeLocked || session.showResults}
            keyboardShouldPersistTaps="always"
            onViewableItemsChanged={onViewableItemsChanged}
            viewabilityConfig={viewabilityConfig}
            initialScrollIndex={currentIndex > 0 ? currentIndex : undefined}
            getItemLayout={(_, index) => ({
              length: pageWidth,
              offset: pageWidth * index,
              index,
            })}
          />
        </Animated.View>
        {typing && currentIndex < session.chunks.length && (() => {
          const review = session.getChunkReview(currentIndex, reviewState);
          return (
            <>
              {/* dev-readout: remove before merge */}
              {__DEV__ && (
                <DevTypingClock
                  clock={typed.attempt?.clock}
                  getAttemptsMs={session.getTypedAttemptsMs}
                  wordCount={session.verse?.text?.split(/\s+/).filter(Boolean).length ?? 0}
                />
              )}
              <View style={styles.typingBarSlot}>
                {review.canContinue && review.display && (
                  <TypingBar
                    result={review.display}
                    isPeeked={review.isPeeked}
                    isRetryResult={review.isRetryResult}
                    canRetry={review.canRetry}
                    allDone={session.allChunksCompleted}
                    onRetry={typed.retry}
                    onNext={session.goToNext}
                    onExit={session.done}
                  />
                )}
              </View>
            </>
          );
        })()}
        </Animated.View>
        {typing && (
          <TypingInput
            focused={currentIndex < session.chunks.length && (!!typed.attempt || !session.allChunksCompleted)}
            onLetter={typed.press}
            onReturn={() => {
              if (session.getChunkReview(currentIndex, reviewState).canContinue) session.goToNext();
            }}
          />
        )}

{!typing && (
        <RecordingBar
          phase={devDemo.recording ? 'recording' : recordingState.phase}
          showMic={currentIndex < session.chunks.length && !session.completedChunks.has(currentIndex)}
          waveformLevels={waveformLevels}
          onStart={(source) => handleMicPress(currentIndex, false, source)}
          onCancel={handleCancel}
          onSubmit={handleSubmit}
          lowRight={wide}
        />
        )}
      </Animated.View>

      {wide && (
        <View style={[styles.rail, { width: rail.width, paddingTop: rail.actionsTop }]}>
          <GlassButton icon="xmark" label="Close" onPress={close} />
        </View>
      )}
      {hasSidebar && (
        <View style={[styles.sidebarButton, { top: insets.top + SIDEBAR_EDGE }]}>
          <GlassButton
            testID="chunk-sidebar-toggle"
            icon="sidebar.left"
            label={chunksHidden ? 'Show chunks' : 'Hide chunks'}
            expanded={!chunksHidden}
            onPress={toggleChunks}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  centered: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadError: {
    paddingHorizontal: 32,
  },
  loadErrorText: {
    fontSize: 16,
    textAlign: 'center',
  },
  progressContainer: {
    flexDirection: 'row',
    height: 4,
    marginHorizontal: 20,
    marginTop: 8,
    // eslint-disable-next-line no-restricted-syntax -- existing value, predates the tokens
    borderRadius: 2,
    overflow: 'hidden',
  },
  progressSegment: {
    flex: 1,
    marginHorizontal: 1,
    // eslint-disable-next-line no-restricted-syntax -- existing value, predates the tokens
    borderRadius: 2,
  },
  chunkContainer: {
    flex: 1,
    padding: 16,
  },
  cardsArea: {
    flex: 1,
    justifyContent: 'center',
    gap: 12,
  },
  cardsTop: { justifyContent: 'flex-start' },
  typingBarSlot: { height: TYPING_BAR_HEIGHT },
  controlsContainer: {
    paddingHorizontal: 20,
    paddingBottom: 40,
    paddingTop: 20,
    alignItems: 'center',
    minHeight: 132,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  retryButton: {
    width: 52,
    height: 52,
    // eslint-disable-next-line no-restricted-syntax -- existing value, predates the tokens
    borderRadius: 26,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pressedControl: {
    opacity: 0.7,
  },
  hiddenControls: {
    opacity: 0,
  },
  nextButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 16,
    paddingHorizontal: 24,
    // eslint-disable-next-line no-restricted-syntax -- existing value, predates the tokens
    borderRadius: 28,
    gap: 8,
  },
  nextButtonText: {
    color: '#fff', // Always white on colored button
    fontSize: 17,
    fontWeight: '600',
  },
  sidebar: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    width: CHUNK_SIDEBAR_WIDTH,
    borderRightWidth: StyleSheet.hairlineWidth,
    zIndex: 1,
  },
  sidebarButton: { position: 'absolute', left: SIDEBAR_EDGE, zIndex: 2 },
  pane: { position: 'absolute', top: 0, bottom: 0 },
  list: { alignSelf: 'flex-end' },
  rail: { position: 'absolute', top: 0, bottom: 0, right: 0, alignItems: 'center' },
  wideHeader: { position: 'absolute', left: 0, right: 0, alignItems: 'center', gap: 14, zIndex: 1 },
  wideTitle: { fontSize: 17, lineHeight: 22, fontWeight: '600', paddingHorizontal: 72 },
  progressWide: { marginHorizontal: 0, marginTop: 0 },
  pageWide: { padding: 0 },
  cardsWide: { position: 'absolute', bottom: WIDE_CARDS.bottom },
  controlsWide: {
    position: 'absolute',
    right: 24,
    bottom: 44,
    paddingHorizontal: 0,
    paddingTop: 0,
    paddingBottom: 0,
    minHeight: 0,
  },
  scoreBadgeRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    marginBottom: 6,
  },
  scoreBadgeInline: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 12,
  },
  scoreBadgeInlineText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
