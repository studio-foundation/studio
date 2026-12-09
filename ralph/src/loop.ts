// RALPH loop - main function
import type { ValidationResult } from '@studio-foundation/contracts';

export interface ExecutionContext {
  attempt: number;
  previousFailures: string[];
}

export interface RetryEvent<T> {
  attempt: number;
  result: T;
  validation: ValidationResult;
  allFailures: string[];
}

export interface RetryStrategy {
  getDelay(attempt: number): number;
}

export interface RalphConfig<T> {
  executor: (context: ExecutionContext) => Promise<T>;
  validator: (result: T) => ValidationResult | Promise<ValidationResult>;
  maxAttempts: number;
  retryStrategy: RetryStrategy;
  onRetry?: (event: RetryEvent<T>) => void | Promise<void>;
  onSuccess?: (result: T, attempts: number) => void | Promise<void>;
  onExhausted?: (lastResult: T, allFailures: string[]) => void | Promise<void>;
  /**
   * Predicate marking a failed result as deterministic — one that a retry
   * cannot fix (e.g. a script process that crashed at startup). When it returns
   * true for a result that failed validation, the loop stops immediately
   * instead of burning the remaining attempts. Success is never re-checked.
   */
  isFatal?: (result: T) => boolean;
  /**
   * Fingerprint of the failure a result carries, compared across attempts. Two
   * consecutive attempts producing the same fingerprint end the loop: the
   * failure is not responding to retries, so the remaining budget would buy
   * nothing. `undefined` means "no comparable failure" and never stops the loop.
   *
   * This is the stochastic counterpart of `isFatal`, which judges one result on
   * its own. A model's output varies between attempts by design; a failure that
   * does not vary with it is coming from somewhere the model cannot reach.
   */
  failureFingerprint?: (result: T) => string | undefined;
  /**
   * False when the executor reports that no further attempt can change the
   * outcome, whatever the result looks like. Checked before validation: the
   * loop returns 'blocked' at once, spending none of the remaining attempts.
   * Absent means every result is retryable.
   */
  isRetryable?: (result: T) => boolean;
  signal?: AbortSignal;
}

export type RalphResult<T> =
  | { status: 'success'; result: T; attempts: number }
  | { status: 'exhausted'; lastResult: T; failures: string[]; attempts: number }
  | { status: 'cancelled'; lastResult?: T; attempts: number }
  | { status: 'blocked'; lastResult: T; attempts: number };

export async function ralph<T>(config: RalphConfig<T>): Promise<RalphResult<T>> {
  const { executor, validator, maxAttempts, retryStrategy, onRetry, onSuccess, onExhausted, isFatal, failureFingerprint, isRetryable, signal } = config;

  let attempt = 1;
  const allFailures: string[] = [];
  let lastResult: T | undefined;
  let lastFingerprint: string | undefined;

  while (attempt <= maxAttempts) {
    // Check cancellation before each attempt
    if (signal?.aborted) {
      return { status: 'cancelled', lastResult, attempts: attempt };
    }

    // 1. Execute avec contexte
    const context: ExecutionContext = {
      attempt,
      previousFailures: [...allFailures]
    };

    let result: T;
    try {
      result = await executor(context);
    } catch (err) {
      // If signal was aborted, the executor likely threw an AbortError
      if (signal?.aborted) {
        return { status: 'cancelled', lastResult, attempts: attempt };
      }
      throw err; // Re-throw non-abort errors
    }

    lastResult = result;

    if (isRetryable?.(result) === false) {
      return { status: 'blocked', lastResult: result, attempts: attempt };
    }

    // 2. Validate
    const validation = await Promise.resolve(validator(result));

    // 3. Si valide → SUCCESS
    if (validation.valid) {
      await onSuccess?.(result, attempt);
      return { status: 'success', result, attempts: attempt };
    }

    // 4. Si invalide → accumuler erreurs
    allFailures.push(...validation.errors);

    // 5. The same failure twice running → stop now. Retrying is a bet that the
    //    next attempt differs; two identical failures are the evidence against
    //    it. Two is the only threshold below the usual max_attempts of 3 that
    //    fires at all, and a higher one would never save an attempt.
    const fingerprint = failureFingerprint?.(result);
    if (fingerprint !== undefined && fingerprint === lastFingerprint) {
      await onExhausted?.(result, allFailures);
      return { status: 'exhausted', lastResult: result, attempts: attempt, failures: allFailures };
    }
    lastFingerprint = fingerprint;

    // 6. Deterministic failure → stop now, don't burn the remaining attempts.
    //    A crashed startup won't heal on attempt 2/3.
    if (isFatal?.(result)) {
      await onExhausted?.(result, allFailures);
      return { status: 'exhausted', lastResult: result, attempts: attempt, failures: allFailures };
    }

    // 7. Si dernière tentative → EXHAUSTED
    if (attempt >= maxAttempts) {
      await onExhausted?.(result, allFailures);
      return { status: 'exhausted', lastResult: result, attempts: attempt, failures: allFailures };
    }

    // Check cancellation before retry
    if (signal?.aborted) {
      return { status: 'cancelled', lastResult: result, attempts: attempt };
    }

    // 8. Callback + delay + retry
    const retryEvent: RetryEvent<T> = {
      attempt,
      result,
      validation,
      allFailures: [...allFailures]
    };
    await onRetry?.(retryEvent);

    const delay = retryStrategy.getDelay(attempt);
    if (delay > 0) {
      await abortableDelay(delay, signal);
    }

    attempt++;
  }

  // Unreachable mais TypeScript est content
  throw new Error('ralph loop should have returned');
}

/** Sleep that resolves immediately if signal is aborted */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
