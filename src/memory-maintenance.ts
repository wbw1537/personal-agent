import { dream } from './dreaming.js';
import type { PrincipalMailbox } from './mailbox.js';
import { MemoryStore, type MemoryManager } from './memory.js';
import type { MemorySources } from './memory-sources.js';
import type { ModelPool } from './models.js';
import { observeMemoryTask, type TelemetryExporter } from './telemetry.js';

type Policy = {
  intervalMs: number;
  owner?: string;
  busy(principal: string): boolean;
  sources(principal: string): MemorySources;
  memory: MemoryManager;
  pool: ModelPool;
  timezone: string;
  exporter?: TelemetryExporter;
  shutdown: AbortSignal;
};

// The Runtime owns this sweep. Each pass considers one bounded batch per
// principal. A missed or interrupted batch stays in SQLite until a later pass.
export class MemoryMaintenance {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private readonly principals = new Set<string>();

  constructor(private readonly policy: Policy) {
    if (policy.owner) this.track(policy.owner);
  }

  track(principal: string) {
    if (this.policy.intervalMs) this.principals.add(principal);
  }

  bind(mailbox: PrincipalMailbox) {
    const { intervalMs, shutdown } = this.policy;
    if (!intervalMs || this.timer || shutdown.aborted) return;
    this.timer = setInterval(() => {
      if (!this.running && !shutdown.aborted) {
        this.running = this.sweep(mailbox).finally(() => { this.running = undefined; });
      }
    }, intervalMs).unref();
  }

  private async sweep(mailbox: PrincipalMailbox) {
    for (const principal of [...this.principals]) {
      if (this.policy.shutdown.aborted) return;
      if (this.policy.busy(principal) || !mailbox.canSubmitBackground(principal)) continue;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, this.policy.shutdown, AbortSignal.timeout(180_000)]);
      try {
        await mailbox.runExclusive(principal, signal, () => this.run(principal, signal),
          'background', () => controller.abort());
      } catch {
        if (!signal.aborted || signal.reason?.name === 'TimeoutError') {
          console.warn(JSON.stringify({ event: 'dreaming_failed', timeout: signal.aborted }));
        }
      }
    }
  }

  private async run(principal: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.policy.busy(principal)) return;
    const { memory, pool, timezone, exporter } = this.policy;
    // Detached workers can release their last cached store while we await
    // the provider. Own a separate handle for persistent databases.
    const store = memory.directory ? new MemoryStore(principal, memory.directory) : memory.store(principal);
    let trace: ReturnType<typeof observeMemoryTask>;
    try {
      if (store.managedEpisodes('active').length || store.managedEpisodes('closing').length) return;
      const result = await dream(store, {
        signal, timezone, sources: this.policy.sources(principal),
        target() {
          const model = pool.maintenance;
          trace = observeMemoryTask(exporter, 'dreaming', principal, model.modelId);
          return model;
        },
      });
      if (result.usage) trace?.usage(result.usage, result.calls);
      trace?.finish(result.status, { episodes: result.episodes, notes: result.notes });
    } catch (error) {
      trace?.finish(signal.aborted ? 'cancelled' : 'failed');
      throw error;
    } finally {
      if (memory.directory) store.close();
    }
  }

  async close() {
    clearInterval(this.timer);
    await this.running;
  }
}
