export interface DebouncedPerformanceGateOptions {
  debounceMs: number;
  nextFrame(callback: () => void): void;
  samples: number;
  update(sample: number): void;
}

export interface DebouncedPerformanceGateResult {
  durationsMs: readonly number[];
  p95Ms: number;
}

/**
 * Measures the user-visible interval from the final input event through the
 * debounced update and its first render opportunity (rAF in the host UI).
 */
export async function measureDebouncedUpdateP95(
  options: DebouncedPerformanceGateOptions,
): Promise<DebouncedPerformanceGateResult> {
  if (!Number.isInteger(options.samples) || options.samples < 1) {
    throw new Error("Performance gate samples must be a positive integer");
  }
  const durationsMs: number[] = [];
  for (let sample = 0; sample < options.samples; sample++) {
    const startedAt = performance.now();
    await new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        try {
          options.update(sample);
          options.nextFrame(() => {
            durationsMs.push(performance.now() - startedAt);
            resolve();
          });
        } catch (error) {
          reject(error);
        }
      }, options.debounceMs);
    });
  }
  const ordered = [...durationsMs].sort((first, second) => first - second);
  const percentileIndex = Math.max(0, Math.ceil(ordered.length * 0.95) - 1);
  return {
    durationsMs,
    p95Ms: ordered[percentileIndex] as number,
  };
}
