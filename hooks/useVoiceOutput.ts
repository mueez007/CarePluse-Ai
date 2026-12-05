"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { createSpeechController, type SpeechController } from "@/lib/tts/client";

interface UseVoiceOutputProps {
  volume?: number;
  persona?: string;
  voiceId?: string;
}

export function useVoiceOutput({
  volume = 1,
  persona = "nurse",
  voiceId,
}: UseVoiceOutputProps = {}) {
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isSupported, setIsSupported] = useState(true);
  const controllerRef = useRef<SpeechController | null>(null);

  useEffect(() => {
    controllerRef.current = createSpeechController(setIsSpeaking);
    if (typeof Audio === "undefined") {
      setIsSupported(false);
    }

    return () => {
      controllerRef.current?.stop();
    };
  }, []);

  const speak = useCallback((text: string) => {
    controllerRef.current?.speak(text, {
      persona,
      voiceId,
      volume,
    });
  }, [persona, voiceId, volume]);

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  return {
    isSpeaking,
    isSupported,
    speak,
    stop,
  };
}
