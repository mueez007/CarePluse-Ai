import { NextRequest, NextResponse } from 'next/server';

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5';
const DEFAULT_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL'; // Sarah (free premade voice)

// Map CarePulse voice personas and onboarding voice styles to free-tier ElevenLabs premade voices.
const PERSONA_VOICE_MAP: Record<string, string> = {
  nurse: 'EXAVITQu4vr4xnSDxMaL',  // Sarah - warm, compassionate
  calm: 'EXAVITQu4vr4xnSDxMaL',
  doctor: 'JBFqnCBsd6RMkjVDRZzb', // George - clear, professional
  clear: 'JBFqnCBsd6RMkjVDRZzb',
  friend: 'FGY2WhTYpPnrIDTdsKH5', // Laura - friendly, upbeat
  warm: 'FGY2WhTYpPnrIDTdsKH5',
};

const MAX_TEXT_LENGTH = 2500;
const MAX_CONCURRENT_REQUESTS = 2;

let activeRequests = 0;
const waitQueue: Array<() => void> = [];

async function acquireSlot(signal: AbortSignal): Promise<void> {
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests += 1;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const idx = waitQueue.indexOf(grant);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(new DOMException('Aborted', 'AbortError'));
    };

    const grant = () => {
      signal.removeEventListener('abort', onAbort);
      activeRequests += 1;
      resolve();
    };

    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });
    waitQueue.push(grant);
  });
}

function releaseSlot() {
  activeRequests = Math.max(0, activeRequests - 1);
  const next = waitQueue.shift();
  if (next) next();
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithConcurrencyRetry(
  url: string,
  init: RequestInit,
  signal: AbortSignal
): Promise<Response> {
  const retryDelaysMs = [350, 750];

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    const res = await fetch(url, init);
    if (res.status !== 429 || attempt === retryDelaysMs.length) {
      return res;
    }
    await res.text().catch(() => {});
    await delay(retryDelaysMs[attempt], signal);
  }

  return fetch(url, init);
}

/**
 * Synthesizes speech audio (audio/mpeg) via ElevenLabs Text-to-Speech API.
 */
export async function POST(request: NextRequest) {
  if (!ELEVENLABS_API_KEY) {
    return NextResponse.json(
      { error: 'ELEVENLABS_API_KEY is not configured' },
      { status: 503 }
    );
  }

  try {
    const body = await request.json();
    const rawText = typeof body?.text === 'string' ? body.text.trim() : '';

    if (!rawText) {
      return NextResponse.json(
        { error: 'Text is required for speech synthesis' },
        { status: 400 }
      );
    }

    const text = rawText.slice(0, MAX_TEXT_LENGTH);
    const personaKey = typeof body?.persona === 'string' ? body.persona.toLowerCase() : '';
    const explicitVoiceId = typeof body?.voiceId === 'string' && /^[a-zA-Z0-9]{10,40}$/.test(body.voiceId)
      ? body.voiceId
      : '';
    const voiceId = explicitVoiceId || PERSONA_VOICE_MAP[personaKey] || DEFAULT_VOICE_ID;
    const modelId = typeof body?.modelId === 'string' && body.modelId.trim()
      ? body.modelId.trim()
      : ELEVENLABS_MODEL;

    await acquireSlot(request.signal);
    let upstream: Response;
    try {
      upstream = await fetchWithConcurrencyRetry(
        `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': ELEVENLABS_API_KEY,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text,
            model_id: modelId,
            voice_settings: {
              stability: 0.5,
              similarity_boost: 0.75,
            },
          }),
          signal: request.signal,
        },
        request.signal
      );
    } finally {
      releaseSlot();
    }

    if (!upstream.ok) {
      const errorText = await upstream.text();
      console.error('ElevenLabs TTS error:', upstream.status, errorText);
      return NextResponse.json(
        { error: 'ElevenLabs TTS request failed' },
        { status: upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502 }
      );
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': upstream.headers.get('content-type') || 'audio/mpeg',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      return new Response(null, { status: 499 });
    }
    console.error('TTS route error:', error);
    return NextResponse.json(
      { error: 'Failed to synthesize speech' },
      { status: 500 }
    );
  }
}
