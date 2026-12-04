import type { CreateSurfaceMessage, DeleteSurfaceMessage, UpdateComponentsMessage, UpdateDataModelMessage } from '@a2ui/web_core/v1_0';

export type A2uiAgentMessage = CreateSurfaceMessage | UpdateComponentsMessage | UpdateDataModelMessage | DeleteSurfaceMessage;

export type A2uiActionMessage = {
  version: '1.0';
  action: {
    name: string;
    surfaceId: string;
    sourceComponentId: string;
    timestamp: string;
    context: Record<string, unknown>;
    userMessage?: string;
  };
};

export type ToolCall = {
  id: string;
  name: string;
  summary?: string;
  durationMs?: number;
  isError?: boolean;
  running?: boolean;
};

export type Message = {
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

export type EpisodePage = {
  episodes: Episode[];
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
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, credentials: 'same-origin' });
  if (!response.ok) throw new HttpError(response.status);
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

export function episodePage(signal: AbortSignal, before?: string) {
  const query = new URLSearchParams({ limit: '4' });
  if (before) query.set('before', before);
  return json<EpisodePage>(`/v1/console/episodes?${query}`, { signal });
}
