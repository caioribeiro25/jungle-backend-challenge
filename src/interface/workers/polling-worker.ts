import type { Logger } from '../../application/ports/observability';

export interface PollingWorkerOptions {
  name: string;
  /** Pausa entre rodadas quando não havia trabalho (ou o lote não veio cheio). */
  intervalMs: number;
  /** Se a rodada processou `batchSize` itens, provavelmente há mais: roda de novo sem pausa. */
  batchSize: number;
  maxErrorBackoffMs?: number;
}

/**
 * Laço genérico "rode, durma, repita" com parada graciosa.
 * Usado pelo publicador da outbox e pelo worker de PENDING_REFERENCE.
 */
export class PollingWorker {
  private running = false;
  private done: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly tick: () => Promise<number>,
    private readonly logger: Logger,
    private readonly options: PollingWorkerOptions,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.done = this.loop();
    this.logger.info('worker started', { worker: this.options.name });
  }

  /** Termina a rodada em andamento e para. */
  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wake?.();
    await this.done;
    this.logger.info('worker stopped', { worker: this.options.name });
  }

  private async loop(): Promise<void> {
    let consecutiveErrors = 0;
    while (this.running) {
      let pause = this.options.intervalMs;
      try {
        const processed = await this.tick();
        consecutiveErrors = 0;
        if (processed >= this.options.batchSize) pause = 0;
      } catch (error) {
        consecutiveErrors += 1;
        pause = Math.min(this.options.intervalMs * 2 ** consecutiveErrors, this.options.maxErrorBackoffMs ?? 30_000);
        this.logger.error('worker tick failed', { worker: this.options.name, consecutiveErrors, err: String(error) });
      }
      if (pause > 0 && this.running) await this.sleep(pause);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
