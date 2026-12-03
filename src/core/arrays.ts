/** 可增长的 Float64 缓冲区，避免为未知样本数反复扩容拷贝。 */
export class Float64Builder {
  private data: Float64Array;
  private len = 0;

  constructor(capacity = 4096) {
    this.data = new Float64Array(Math.max(1, capacity));
  }

  push(value: number): void {
    if (this.len === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.len++] = value;
  }

  get length(): number {
    return this.len;
  }

  /** 只读视图，长度等于已写入元素数。 */
  view(): Float64Array {
    return this.data.subarray(0, this.len);
  }

  toArray(): Float64Array {
    return this.data.slice(0, this.len);
  }
}