import { cache } from '@/lib/cache/upstash';

export class CircuitBreaker {
  constructor(private name: string) {
    this.key = `cb:${name}`;
  }

  private key: string;

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = await cache.get(`cb:${this.name}`) as { state: string; failures: number; lastFailure: number } | null;
    const now = Date.now();

    if (state?.state === 'open') {
      if (Date.now() - state.lastFailure > 30000) {
        await cache.set(`cb:${this.name}`, { state: 'half-open', failures: 0, lastFailure: 0 });
      } else {
        throw new Error('Circuit open');
      }
    }

    try {
      const result = await fn();
      await this.onSuccess();
      return result;
    } catch (e) {
      await this.onFailure();
      throw e;
    }
  }

  private async onSuccess() {
    await cache.set(`cb:${this.name}`, { state: 'closed', failures: 0, lastFailure: 0 });
  }

  private async onFailure() {
    const state = (await cache.get(`cb:${this.name}`)) as { state: string; failures: number; lastFailure: number } | null || { state: 'closed', failures: 0, lastFailure: 0 };
    const failures = (state.failures || 0) + 1;
    const newState = failures >= 5 ? 'open' : state.state;
    await cache.set(`cb:${this.name}`, {
      state: newState,
      failures: (state.failures || 0) + 1,
      lastFailure: Date.now(),
    });
  }
}