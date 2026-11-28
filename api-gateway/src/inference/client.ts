import timers from "node:timers/promises";
import { InferenceError, type InferenceProvider, type InferenceRequest, type InferenceResult } from "./provider.js";

export const defaultPolicy = {
  maxAttempts: 3, attemptTimeoutMs: 1000, totalDeadlineMs: 3000, baseDelayMs: 200, maxConcurrency: 5,
} as const;

type Policy = { [K in keyof typeof defaultPolicy]: number };

function timeoutError() {
  return new InferenceError("timeout", "Inference timed out");
}

// Reject promptly even if a provider is slow to acknowledge cancellation.
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class ResilientInferenceClient implements InferenceProvider {
  private active = 0;
  private readonly waiting = new Set<() => void>();
  private readonly policy: Policy;

  constructor(private readonly provider: InferenceProvider, overrides: Partial<Policy> = {}) {
    this.policy = { ...defaultPolicy, ...overrides };
    for (const [key, value] of Object.entries(this.policy)) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2 ** 31 - 1) {
        throw new RangeError(`Invalid inference policy: ${key}`);
      }
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.active < this.policy.maxConcurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const admit = () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = () => {
        this.waiting.delete(admit);
        reject(signal.reason);
      };
      this.waiting.add(admit);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private release(): void {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next(); // Transfer the occupied slot directly to the oldest waiter.
    } else {
      this.active--;
    }
  }

  private async attempt(request: InferenceRequest, signal: AbortSignal, deadline: number): Promise<InferenceResult> {
    await this.acquire(signal);
    const timerController = new AbortController();
    const attemptSignal = AbortSignal.any([signal, timerController.signal]);
    const expiresAt = Math.min(deadline, performance.now() + this.policy.attemptTimeoutMs);
    const timer = setTimeout(() => timerController.abort(timeoutError()), Math.ceil(expiresAt - performance.now()));
    // The provider owns the slot until it settles, even if its caller has already timed out.
    const work = Promise.resolve().then(() => {
      attemptSignal.throwIfAborted();
      if (performance.now() >= expiresAt) throw timeoutError();
      return this.provider.invoke(request, attemptSignal);
    }).finally(() => this.release());
    try {
      const result = await untilAborted(work, attemptSignal);
      if (performance.now() >= expiresAt) throw timeoutError();
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async invoke(request: InferenceRequest, caller: AbortSignal): Promise<InferenceResult> {
    const deadline = performance.now() + this.policy.totalDeadlineMs;
    const controller = new AbortController();
    const signal = AbortSignal.any([caller, controller.signal]);
    const timer = setTimeout(() => controller.abort(timeoutError()), this.policy.totalDeadlineMs);
    try {
      for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        if (performance.now() >= deadline) throw timeoutError();
        const start = performance.now();
        const delay = this.policy.baseDelayMs * 2 ** (attempt - 1);
        let outcome = "success";
        try {
          return await this.attempt(request, signal, deadline);
        } catch (error) {
          outcome = signal.aborted ? (caller.aborted ? "cancelled" : "timeout") :
            error instanceof InferenceError ? error.kind : "error";
          signal.throwIfAborted();
          if (performance.now() >= deadline) throw timeoutError();
          if (!(error instanceof InferenceError) || !["transient", "timeout"].includes(error.kind) ||
              attempt >= this.policy.maxAttempts) throw error;
          if (delay >= deadline - performance.now()) throw error;
        } finally {
          console.log(JSON.stringify({ event: "inference_attempt", requestId: request.requestId, attempt,
            outcome, latencyMs: Math.round(performance.now() - start) }));
        }
        try {
          await timers.setTimeout(delay, undefined, { signal });
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
