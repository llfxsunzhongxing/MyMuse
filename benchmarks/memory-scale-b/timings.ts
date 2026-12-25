// Millisecond histograms with 1/16 ms resolution in the common range.
// Per-observation storage is constant even for day-long runs. Overflow is
// refused rather than reported as a shorter latency.
export class Timings {
  private bins = new Uint32Array(2000 * 16 + 58001);
  length = 0;
  max = 0;

  push(ms: number) {
    if (!Number.isFinite(ms) || ms < 0 || ms > 60000 || this.length >= 0xffffffff)
      throw new RangeError("Invalid sample or interruption");
    const index = ms < 2000 ? Math.round(ms * 16) : 32000 + Math.round(ms - 2000);
    this.bins[index]++;
    this.max = Math.max(this.max, ms);
    this.length++;
  }

  clear() {
    this.bins.fill(0);
    this.length = 0;
    this.max = 0;
  }

  quantile(percent: number): number | null {
    if (!Number.isInteger(percent) || percent < 1 || percent > 100)
      throw new RangeError("Invalid percentile");
    if (!this.length) return null;
    let need = Math.ceil((percent * this.length) / 100);
    for (let i = 0; i < this.bins.length; i++) {
      need -= this.bins[i];
      if (need <= 0) return i < 32000 ? i / 16 : 2000 + (i - 32000);
    }
    throw new Error("Counter mismatch");
  }

  summary() {
    return {
      n: this.length,
      p95: this.quantile(95),
      max: this.length ? this.max : null,
      p50: this.quantile(50),
      p99: this.length >= 100 ? this.quantile(99) : null,
    };
  }
}
