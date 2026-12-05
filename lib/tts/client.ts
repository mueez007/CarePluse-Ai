export interface SpeechOptions {
  persona?: string;
  voiceId?: string;
  volume?: number;
}

interface QueuedUtterance {
  text: string;
  options: SpeechOptions;
}

interface PrefetchedUtterance {
  item: QueuedUtterance;
  abortController: AbortController;
  urlPromise: Promise<string | null>;
}

/**
 * Strips emojis and markdown formatting so ElevenLabs reads clean natural speech.
 */
export function cleanTextForSpeech(text: string): string {
  return text
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu, '')
    .replace(/[*_~`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchTtsAudioUrl(
  text: string,
  options: SpeechOptions,
  signal: AbortSignal
): Promise<string | null> {
  try {
    const res = await fetch('/api/ai/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        persona: options.persona,
        voiceId: options.voiceId,
      }),
      signal,
    });

    if (!res.ok) {
      console.warn('ElevenLabs TTS returned status:', res.status);
      return null;
    }

    const blob = await res.blob();
    if (signal.aborted || blob.size === 0) return null;
    return URL.createObjectURL(blob);
  } catch (err: any) {
    if (err?.name !== 'AbortError') {
      console.warn('ElevenLabs TTS request failed:', err);
    }
    return null;
  }
}

function playAudioUrl(
  url: string,
  volume: number,
  registerCancel: (cancel: () => void) => void
): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const audio = new Audio(url);
    audio.volume = volume;

    const finish = () => {
      if (settled) return;
      settled = true;
      audio.onended = null;
      audio.onerror = null;
      resolve();
    };

    audio.onended = finish;
    audio.onerror = finish;

    registerCancel(() => {
      audio.pause();
      audio.src = '';
      finish();
    });

    audio.play().catch((err) => {
      console.warn('Audio playback failed:', err);
      finish();
    });
  });
}

export interface SpeechController {
  enqueue: (text: string, options?: SpeechOptions) => void;
  speak: (text: string, options?: SpeechOptions) => void;
  stop: () => void;
}

/**
 * Creates a sequential ElevenLabs-only TTS playback controller that prefetches
 * at most one utterance ahead so concurrent request limits are never exceeded.
 */
export function createSpeechController(
  onSpeakingChange?: (speaking: boolean) => void
): SpeechController {
  let generation = 0;
  let isProcessing = false;
  let queue: QueuedUtterance[] = [];
  let prefetched: PrefetchedUtterance | null = null;
  let activeFetchAbort: AbortController | null = null;
  let cancelActivePlayback: (() => void) | null = null;

  const setSpeaking = (speaking: boolean) => {
    onSpeakingChange?.(speaking);
  };

  const startPrefetch = (item: QueuedUtterance): PrefetchedUtterance => {
    const abortController = new AbortController();
    const urlPromise = fetchTtsAudioUrl(item.text, item.options, abortController.signal);
    return { item, abortController, urlPromise };
  };

  const processLoop = async (gen: number) => {
    isProcessing = true;
    setSpeaking(true);

    try {
      while ((prefetched !== null || queue.length > 0) && generation === gen) {
        let currentItem: QueuedUtterance;
        let url: string | null;

        if (prefetched) {
          const current = prefetched;
          prefetched = null;
          currentItem = current.item;
          activeFetchAbort = current.abortController;
          url = await current.urlPromise;
        } else {
          currentItem = queue.shift()!;
          const abortController = new AbortController();
          activeFetchAbort = abortController;
          url = await fetchTtsAudioUrl(currentItem.text, currentItem.options, abortController.signal);
        }

        activeFetchAbort = null;

        if (generation !== gen) {
          if (url) URL.revokeObjectURL(url);
          break;
        }

        // Prefetch only the single next item while the current ElevenLabs clip plays.
        if (!prefetched && queue.length > 0 && generation === gen) {
          prefetched = startPrefetch(queue.shift()!);
        }

        if (url) {
          try {
            await playAudioUrl(
              url,
              currentItem.options.volume ?? 1,
              (cancel) => {
                cancelActivePlayback = cancel;
              }
            );
          } finally {
            cancelActivePlayback = null;
            URL.revokeObjectURL(url);
          }
        }
      }
    } finally {
      if (generation === gen) {
        isProcessing = false;
        setSpeaking(false);
      }
    }
  };

  const enqueue = (text: string, options: SpeechOptions = {}) => {
    const cleaned = cleanTextForSpeech(text);
    if (!cleaned) return;

    const gen = generation;
    queue.push({ text: cleaned, options });

    if (!isProcessing) {
      void processLoop(gen);
    }
  };

  const stop = () => {
    generation += 1;
    queue = [];

    if (activeFetchAbort) {
      activeFetchAbort.abort();
      activeFetchAbort = null;
    }

    if (prefetched) {
      const pending = prefetched;
      prefetched = null;
      pending.abortController.abort();
      pending.urlPromise.then((url) => {
        if (url) URL.revokeObjectURL(url);
      });
    }

    if (cancelActivePlayback) {
      cancelActivePlayback();
      cancelActivePlayback = null;
    }

    isProcessing = false;
    setSpeaking(false);
  };

  const speak = (text: string, options: SpeechOptions = {}) => {
    stop();
    enqueue(text, options);
  };

  return { enqueue, speak, stop };
}
