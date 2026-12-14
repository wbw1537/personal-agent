import { useCallback, useEffect, useRef, useState } from 'react';
import { jsonPost, request } from './api.ts';
import {
  buildSpeechPayload, buildTranscriptionForm, MAX_RECORDING_BYTES, MAX_RECORDING_MS, splitSpeechChunks,
} from './voice-protocol.ts';

type ReportError = (error: unknown, message: string) => void;
type Capture = { controller: AbortController; stream?: MediaStream; recorder?: MediaRecorder; timer?: number };
type Playback = { id: string; controller: AbortController; audio?: HTMLAudioElement; url?: string };

const audioFormats = [
  ['audio/webm;codecs=opus', 'webm'], ['audio/mp4', 'm4a'], ['audio/ogg;codecs=opus', 'ogg'],
] as const;

function releaseCapture(capture: Capture) {
  if (capture.timer !== undefined) window.clearTimeout(capture.timer);
  capture.timer = undefined;
  capture.controller.abort();
  capture.stream?.getTracks().forEach(track => track.stop());
  if (capture.recorder && capture.recorder.state !== 'inactive') capture.recorder.stop();
}

function releasePlayback(playback: Playback) {
  playback.controller.abort();
  if (playback.audio) {
    playback.audio.pause();
    playback.audio.removeAttribute('src');
    playback.audio.load();
    playback.audio = undefined;
  }
  if (playback.url) {
    URL.revokeObjectURL(playback.url);
    playback.url = undefined;
  }
}

function playBlob(playback: Playback, blob: Blob, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    playback.url = url;
    playback.audio = audio;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      audio.onended = null;
      audio.onerror = null;
      if (playback.audio === audio) playback.audio = undefined;
      if (playback.url === url) {
        URL.revokeObjectURL(url);
        playback.url = undefined;
      }
    };
    const onAbort = () => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      cleanup();
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    audio.onended = () => { cleanup(); resolve(); };
    audio.onerror = () => { cleanup(); reject(new Error('Audio playback failed')); };
    audio.play().catch(error => { cleanup(); reject(error); });
  });
}

export function useVoice(append: (text: string) => void, reportError: ReportError) {
  const capture = useRef<Capture | null>(null);
  const playback = useRef<Playback | null>(null);
  const [recording, setRecording] = useState<'idle' | 'opening' | 'recording' | 'uploading'>('idle');
  const [speaking, setSpeaking] = useState<string | null>(null);

  useEffect(() => () => {
    if (capture.current) releaseCapture(capture.current);
    if (playback.current) releasePlayback(playback.current);
    capture.current = null;
    playback.current = null;
  }, []);

  function endCapture(current: Capture) {
    if (capture.current !== current) return;
    capture.current = null;
    releaseCapture(current);
    setRecording('idle');
  }

  async function record() {
    if (capture.current) {
      if (capture.current.recorder?.state === 'recording') capture.current.recorder.stop();
      return;
    }
    const current: Capture = { controller: new AbortController() };
    const { signal } = current.controller;
    capture.current = current;
    setRecording('opening');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      current.stream = stream;
      if (signal.aborted) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const supported = audioFormats.find(([format]) => MediaRecorder.isTypeSupported(format));
      const recorder = new MediaRecorder(stream, { ...(supported && { mimeType: supported[0] }) });
      current.recorder = recorder;
      const chunks: Blob[] = [];
      let bytes = 0;
      recorder.ondataavailable = ({ data }) => {
        if (signal.aborted || !data.size) return;
        chunks.push(data);
        bytes += data.size;
        if (bytes >= MAX_RECORDING_BYTES && recorder.state === 'recording') recorder.stop();
      };
      recorder.onerror = () => {
        if (signal.aborted) return;
        endCapture(current);
        reportError(undefined, '录音失败');
      };
      recorder.onstop = async () => {
        if (current.timer !== undefined) window.clearTimeout(current.timer);
        current.timer = undefined;
        stream.getTracks().forEach(track => track.stop());
        if (signal.aborted) return;
        setRecording('uploading');
        try {
          if (!bytes) return;
          if (bytes > MAX_RECORDING_BYTES) {
            reportError(undefined, '录音过长');
            return;
          }
          const mime = recorder.mimeType || chunks[0].type;
          const extension = audioFormats.find(([type]) => mime.split(';')[0] === type.split(';')[0])?.[1] ?? 'webm';
          const form = buildTranscriptionForm(new Blob(chunks, { type: mime }), extension);
          const response = await request('/v1/audio/transcriptions', { method: 'POST', body: form, signal });
          const transcript = response.headers.get('Content-Type')?.includes('application/json')
            ? (await response.json()).text : await response.text();
          if (!signal.aborted && typeof transcript === 'string' && transcript.trim()) append(transcript.trim());
        } catch (error) {
          if (!signal.aborted) reportError(error, '转写失败');
        } finally {
          endCapture(current);
        }
      };
      recorder.start(500);
      current.timer = window.setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, MAX_RECORDING_MS);
      setRecording('recording');
    } catch (error) {
      if (signal.aborted) return;
      endCapture(current);
      reportError(error, '无法开启麦克风');
    }
  }

  const endPlayback = useCallback((current: Playback) => {
    if (playback.current !== current) return;
    playback.current = null;
    releasePlayback(current);
    setSpeaking(null);
  }, []);

  const speak = useCallback(async (id: string, text: string) => {
    if (playback.current) {
      const previous = playback.current;
      endPlayback(previous);
      if (previous.id === id) return;
    }
    const chunks = splitSpeechChunks(text);
    if (!chunks.length) return;
    const current: Playback = { id, controller: new AbortController() };
    const { signal } = current.controller;
    playback.current = current;
    setSpeaking(id);
    try {
      for (const chunk of chunks) {
        if (signal.aborted) return;
        const response = await request('/v1/audio/speech', { ...jsonPost(buildSpeechPayload(chunk)), signal });
        const blob = await response.blob();
        if (signal.aborted) return;
        await playBlob(current, blob, signal);
      }
      if (!signal.aborted) endPlayback(current);
    } catch (error) {
      if (signal.aborted) return;
      endPlayback(current);
      reportError(error, '无法播放语音');
    }
  }, [endPlayback, reportError]);

  return { record, recording, speak, speaking };
}
