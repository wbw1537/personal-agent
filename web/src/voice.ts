import { useCallback, useEffect, useRef, useState } from 'react';
import { jsonPost, request } from './api.ts';

type ReportError = (error: unknown, message: string) => void;
type Capture = { controller: AbortController; stream?: MediaStream; recorder?: MediaRecorder };
type Playback = { id: string; controller: AbortController; audio?: HTMLAudioElement; url?: string };

const audioFormats = [
  ['audio/webm;codecs=opus', 'webm'], ['audio/mp4', 'm4a'], ['audio/ogg;codecs=opus', 'ogg'],
] as const;
const maxRecordingBytes = 4 * 1024 * 1024;

function releaseCapture(capture: Capture) {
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
  }
  if (playback.url) URL.revokeObjectURL(playback.url);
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
        if (bytes >= maxRecordingBytes && recorder.state === 'recording') recorder.stop();
      };
      recorder.onerror = () => {
        if (signal.aborted) return;
        endCapture(current);
        reportError(undefined, '录音失败');
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach(track => track.stop());
        if (signal.aborted) return;
        setRecording('uploading');
        try {
          if (!bytes) return;
          if (bytes > maxRecordingBytes) {
            reportError(undefined, '录音过长');
            return;
          }
          const mime = recorder.mimeType || chunks[0].type;
          const extension = audioFormats.find(([type]) => mime.split(';')[0] === type.split(';')[0])?.[1] ?? 'webm';
          const form = new FormData();
          form.append('file', new Blob(chunks, { type: mime }), 'recording.' + extension);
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
    const current: Playback = { id, controller: new AbortController() };
    const { signal } = current.controller;
    playback.current = current;
    setSpeaking(id);
    try {
      const response = await request('/v1/audio/speech', { ...jsonPost({ input: text }), signal });
      const blob = await response.blob();
      if (signal.aborted) return;
      current.url = URL.createObjectURL(blob);
      const audio = new Audio(current.url);
      current.audio = audio;
      audio.onended = () => endPlayback(current);
      audio.onerror = () => {
        if (signal.aborted) return;
        endPlayback(current);
        reportError(undefined, '无法播放语音');
      };
      await audio.play();
    } catch (error) {
      if (signal.aborted) return;
      endPlayback(current);
      reportError(error, '无法播放语音');
    }
  }, [endPlayback, reportError]);

  return { record, recording, speak, speaking };
}
