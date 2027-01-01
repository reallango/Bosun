/**
 * One live viewer's queue: at most one frame is held, so a viewer that cannot keep up misses frames instead of making
 * Bosun's memory grow. The route pulls parts from here and writes them into its response.
 */
import { framePart } from './multipart';
import type { Frame } from './frames';
import type { LiveEnd, LiveViewer } from './live';

export class ViewerSlot implements LiveViewer {
  private next: Buffer | null = null;
  private wake: (() => void) | null = null;
  finished: LiveEnd | null = null;
  frames = 0;

  deliver(frame: Frame): void {
    if (this.finished) return;
    // A frame the viewer has not taken yet is replaced: it wants the newest picture, not every picture.
    this.next = framePart(frame);
    this.notify();
  }

  finish(reason: LiveEnd): void {
    this.finished = reason;
    this.notify();
  }

  /** Take the waiting part, or wait for one while the stream is connected. */
  async take(): Promise<{ part: Buffer } | { end: LiveEnd }> {
    for (;;) {
      if (this.next) {
        const part = this.next;
        this.next = null;
        this.frames += 1;
        return { part };
      }
      if (this.finished) return { end: this.finished };
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}
