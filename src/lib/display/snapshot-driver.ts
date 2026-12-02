/**
 * The snapshot display driver: a package script returns a frame (RGB565 + size) and another sends input through the
 * platform's own APIs (Hyper-V WMI today). There is no long-lived socket; the SSH exec is the transport and the manager
 * caches the driver so successive MCP calls do not reload the package spec.
 */
import { loadWidgetSpec, runScript, type LoadedSpec, type ScriptResult } from '@/lib/widgets/runtime/execute';
import type { MouseButton, Screenshot } from './rfb';
import type { DisplayDriver } from './manager';
import type { DisplayEndpoint } from './endpoint';
import { isRetryableThumbnailError, parseSnapshotFrame, rgb565ToPng } from './snapshot';
import { chunkVkEvents, textToVkEvents, vkEvents, type VkEvent } from './vk';
import { isCtrlAltDelete } from './keysym';

export const SNAPSHOT_MAX_OUTPUT = 4 * 1024 * 1024;
const THUMBNAIL_RETRIES = 3;
const THUMBNAIL_RETRY_MS = 500;

export type SnapshotRunner = (scriptId: string, args: Record<string, unknown>) => Promise<ScriptResult>;

export interface SnapshotDriverOptions {
  serverId: string;
  vmId: string;
  endpoint: DisplayEndpoint;
  loaded: LoadedSpec;
  runner?: SnapshotRunner;
  sleep?: (ms: number) => Promise<void>;
}

function lastError(r: ScriptResult): string {
  return r.protocol.error || r.stderr.trim().split('\n').pop() || 'The display script failed.';
}

export class SnapshotDriver implements DisplayDriver {
  readonly protocol = 'snapshot';
  private closedFlag = false;
  private lastImageWidth = 0;
  private lastImageHeight = 0;
  private lastScreenWidth = 0;
  private lastScreenHeight = 0;

  constructor(private readonly opts: SnapshotDriverOptions) {}

  static async open(opts: { serverId: string; vmId: string; endpoint: DisplayEndpoint }): Promise<SnapshotDriver> {
    const { endpoint } = opts;
    if (endpoint.protocol !== 'snapshot') throw new Error(`Not a snapshot display: ${endpoint.protocol}`);
    if (!endpoint.widgetType) throw new Error('The snapshot display does not name its widget type.');
    if (!endpoint.screenshot || !endpoint.input) throw new Error('The snapshot display does not name its screenshot and input scripts.');
    const loaded = await loadWidgetSpec(endpoint.widgetType);
    if (!loaded) throw new Error('The widget that offered this display is no longer installed.');
    return new SnapshotDriver({ ...opts, loaded });
  }

  get closed(): boolean { return this.closedFlag; }

  private get targetParam(): string { return this.opts.endpoint.targetParam || 'id'; }

  private run(scriptId: string, args: Record<string, unknown>): Promise<ScriptResult> {
    const runner = this.opts.runner
      ?? ((id, a) => runScript(this.opts.serverId, this.opts.loaded, id, a, { maxOutput: SNAPSHOT_MAX_OUTPUT }));
    return runner(scriptId, args);
  }

  private async sleep(ms: number): Promise<void> {
    if (this.opts.sleep) return this.opts.sleep(ms);
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  async screenshot(maxWidth?: number): Promise<Screenshot> {
    const script = this.opts.endpoint.screenshot;
    if (!script) throw new Error('The snapshot display has no screenshot script.');
    const args = { [this.targetParam]: this.opts.vmId, width: String(maxWidth ?? 0) };
    let result: ScriptResult | null = null;
    for (let attempt = 0; attempt < THUMBNAIL_RETRIES; attempt++) {
      result = await this.run(script, args);
      if (result.success && !result.protocol.error) break;
      const message = lastError(result);
      if (!isRetryableThumbnailError(message) || attempt === THUMBNAIL_RETRIES - 1) throw new Error(message);
      await this.sleep(THUMBNAIL_RETRY_MS);
    }
    if (!result || !result.success || result.protocol.error) throw new Error(result ? lastError(result) : 'The screenshot script failed.');
    const frame = parseSnapshotFrame(result.stdout);
    if (!frame.ok) throw new Error(frame.error);
    const shot = rgb565ToPng(frame.value, maxWidth);
    this.lastImageWidth = shot.width;
    this.lastImageHeight = shot.height;
    this.lastScreenWidth = shot.screenWidth;
    this.lastScreenHeight = shot.screenHeight;
    return shot;
  }

  private scale(x: number, y: number): { x: number; y: number } {
    if (!this.lastImageWidth || !this.lastScreenWidth) return { x, y };
    return {
      x: Math.max(0, Math.min(this.lastScreenWidth - 1, Math.round((x * this.lastScreenWidth) / this.lastImageWidth))),
      y: Math.max(0, Math.min(this.lastScreenHeight - 1, Math.round((y * this.lastScreenHeight) / this.lastImageHeight))),
    };
  }

  private async input(args: Record<string, unknown>): Promise<void> {
    const script = this.opts.endpoint.input;
    if (!script) throw new Error('The snapshot display has no input script.');
    const result = await this.run(script, { [this.targetParam]: this.opts.vmId, ...args });
    if (!result.success || result.protocol.error) throw new Error(lastError(result));
  }

  async click(x: number, y: number, button: MouseButton = 'left', double = false): Promise<void> {
    const p = this.scale(x, y);
    await this.input({ action: 'click', x: String(p.x), y: String(p.y), button, double: double ? 'true' : 'false' });
  }

  async move(x: number, y: number): Promise<void> {
    const p = this.scale(x, y);
    await this.input({ action: 'move', x: String(p.x), y: String(p.y) });
  }

  async scroll(x: number, y: number, dy: number): Promise<void> {
    const p = this.scale(x, y);
    await this.input({ action: 'scroll', x: String(p.x), y: String(p.y), dy: String(dy) });
  }

  async type(text: string): Promise<void> {
    await this.keyseq(textToVkEvents(text));
  }

  async key(keys: string): Promise<void> {
    if (isCtrlAltDelete(keys)) { await this.ctrlAltDel(); return; }
    await this.keyseq(vkEvents(keys));
  }

  /** TypeText sends each character's code as a VK and corrupts lower-case text; send VK key events instead. */
  async keyseq(events: VkEvent[]): Promise<void> {
    for (const chunk of chunkVkEvents(events)) {
      await this.input({ action: 'keyseq', events: JSON.stringify(chunk) });
    }
  }

  async vk(vk: number, down: boolean): Promise<void> {
    await this.input({ action: 'vk', vk: String(vk), down: down ? 'true' : 'false' });
  }

  async ctrlAltDel(): Promise<void> {
    await this.input({ action: 'ctrl-alt-del' });
  }

  close(): void { this.closedFlag = true; }
}
