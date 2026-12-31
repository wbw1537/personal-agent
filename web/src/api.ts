import type { A2uiAgentMessage } from '../../packages/a2ui-kit/src/index.ts';
export type { A2uiAgentMessage, A2uiActionMessage } from '../../packages/a2ui-kit/src/index.ts';

export type ToolCall = {
  id: string;
  name: string;
  summary?: string;
  durationMs?: number;
  isError?: boolean;
  running?: boolean;
};

export type FileCardData = { name: string; size: number; id?: string; local?: File; url?: string };
export type Message = {
  files?: FileCardData[];
  progress?: string;
  interruption?: 'timeout' | 'aborted' | 'error' | 'length';
  previews?: string[];
  imageCount?: number;
  diagrams?: string[];
  browserSince?: number;
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
  toolCalls?: ToolCall[];
  a2ui?: A2uiAgentMessage[];
  turnId?: string;
  pending?: boolean;
  notice?: string;
};

export type Episode = {
  episode_id: string;
  started_at: number;
  summary: string;
  turns: Message[];
};

export type InterruptedInput = { id: string; text: string; attachments: number; timestamp: number };
export type EpisodePage = {
  episodes: Episode[];
  interrupted?: InterruptedInput[];
  pending?: string[];
  historyVersion?: string;
  hasMore: boolean;
  nextBefore?: string;
};

export type Proactive = {
  id: string;
  urgency: 'low' | 'normal' | 'critical';
  title?: string;
  text: string;
  createdAt: string;
};

export type Auth = { authenticated: boolean; authMode?: 'token' | 'trusted-lan' };

export class HttpError extends Error {
  readonly status: number;
  readonly reason?: string;
  constructor(status: number, reason?: string) {
    super(`HTTP ${status}`);
    this.status = status;
    this.reason = reason;
  }
}

export async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, credentials: 'same-origin' });
  if (!response.ok) {
    const detail = path === '/v1/turn' && [400, 503].includes(response.status)
      ? await response.json().catch(() => null) : null;
    throw new HttpError(response.status, detail?.error);
  }
  return response;
}

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json();
}

export function jsonPost(body: object): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export async function episodePage(signal: AbortSignal, before?: string) {
  const query = new URLSearchParams({ limit: '4' });
  if (before) query.set('before', before);
  const page = await json<EpisodePage>(`/v1/console/episodes?${query}`, { signal });
  for (const episode of page.episodes) {
    for (const turn of episode.turns) {
      for (const file of turn.files ?? []) file.url = '/v1/console/files/' + episode.episode_id + '/' + file.id;
    }
  }
  return page;
}

// The same history version can survive an outage. A failed GET must recover
// even if no further event arrives. Never replay a chat submission.
export function refreshEpisodePage(ready: (page: EpisodePage) => void, failed: (error: unknown) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let retry: ReturnType<typeof setTimeout>;
  let delay = 1000;
  async function load() {
    let page: EpisodePage;
    try {
      page = await episodePage(AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HttpError && error.status < 500 && error.status !== 408 && error.status !== 429) {
        failed(error);
        return;
      }
      retry = setTimeout(load, delay);
      delay = Math.min(delay * 2, 30_000);
      return;
    }
    if (!signal.aborted) ready(page);
  }
  void load();
  return () => { controller.abort(); clearTimeout(retry); };
}
