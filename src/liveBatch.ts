// Owned by one Durable Object. Concurrent commits share one read of the latest
// counters. A write arriving during that read must get a subsequent snapshot.
export class LiveBatch {
  private pending?: { tradeOnly: boolean; done: Promise<void> };
  private tail = Promise.resolve();

  private readonly publish: (tradeOnly: boolean) => Promise<void>;
  private readonly delay: () => Promise<void>;

  constructor(publish: (tradeOnly: boolean) => Promise<void>, delay = () => new Promise<void>(resolve => setTimeout(resolve, 25))) {
    this.publish = publish;
    this.delay = delay;
  }

  enqueue(tradeOnly: boolean): Promise<void> {
    if (this.pending) {
      this.pending.tradeOnly &&= tradeOnly;
      return this.pending.done;
    }
    // Fixed window from the first notification, even under sustained writes.
    // Serialise reads so older counters never arrive after newer ones.
    const next = { tradeOnly, done: this.tail };
    this.pending = next;
    next.done = Promise.all([this.tail, this.delay()]).then(() => {
      this.pending = undefined;
      return this.publish(next.tradeOnly);
    });
    // The caller receives failures, but subsequent writes still get a turn.
    this.tail = next.done.catch(() => {});
    return next.done;
  }
}
