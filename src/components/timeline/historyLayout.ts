import type { HistoryPageRef } from "../../types/agent";

// The native scrollbar reserves the full range before the first read.
// Measured offsets describe the content. Map scroll position, never scale text.
export class HistoryLayout {
  readonly offsets: number[] = [0];
  readonly targets = new Map<string, number>();
  readonly reserved: number;
  constructor(readonly refs: HistoryPageRef[], measurements: WeakMap<HistoryPageRef, number>) {
    let reserved = 0;
    for (const [i, page] of refs.entries()) {
      const estimate = page.estimatedHeight ?? page.count * 100;
      reserved += estimate;
      this.offsets.push(this.offsets[i] + (measurements.get(page) ?? estimate));
      for (const item of page.navigation ?? []) this.targets.set(item.id, i);
      this.targets.set(page.firstId, i);
    }
    this.reserved = reserved;
  }

  get height() { return this.offsets[this.refs.length]; }

  measure(index: number, height: number) {
    const delta = height - (this.offsets[index + 1] - this.offsets[index]);
    if (delta) for (let i = index + 1; i < this.offsets.length; ++i) this.offsets[i] += delta;
  }

  indexAt(y: number) {
    let low = 0, high = this.refs.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.offsets[mid + 1] <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  // At the boundary of the live tail resume scrolling at native speed.
  extent(viewport: number) {
    return Math.min(this.reserved, this.height) <= viewport ? this.height : this.reserved;
  }

  toContent(y: number, viewport: number) {
    return mapOffset(y, this.extent(viewport), this.height, viewport);
  }

  toScroll(y: number, viewport: number) {
    return mapOffset(y, this.height, this.extent(viewport), viewport);
  }
}

function mapOffset(y: number, from: number, to: number, viewport: number) {
  if (from === to || y <= 0) return y;
  if (y >= from - viewport) return y + to - from;
  return y * (to - viewport) / (from - viewport);
}
