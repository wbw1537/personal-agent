import type { Output } from './contract.js';

export type ConsoleResult =
  | ({ type: 'done'; turnId: string } & Output)
  | { type: 'error'; category: string; message: string };

// Only authenticated Console requests for the server's single default principal
// use this index. Pi owns durable history. Keep a short window for lost SSE tails.
export class ConsoleTurns {
  private readonly running = new Map<string, AbortController>();
  private readonly results = new Map<string, { result: ConsoleResult; timer: NodeJS.Timeout }>();

  start(id: string, controller: AbortController) {
    if (this.running.has(id) || this.results.has(id)) return false;
    this.running.set(id, controller);
    return true;
  }

  pending() { return [...this.running.keys()]; }

  status(id: string) {
    return this.running.has(id) ? { type: 'pending' } : this.results.get(id)?.result;
  }

  stop(id: string) { this.running.get(id)?.abort(); }

  finish(id: string, result: ConsoleResult) {
    this.running.delete(id);
    if (this.results.size >= 32) {
      const oldest = this.results.keys().next().value!;
      clearTimeout(this.results.get(oldest)!.timer);
      this.results.delete(oldest);
    }
    const timer = setTimeout(() => this.results.delete(id), 15 * 60_000).unref();
    this.results.set(id, { result, timer });
  }
}
