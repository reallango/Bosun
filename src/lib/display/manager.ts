/**
 * Display drivers and the per-(principal, server, VM) connection cache the MCP tools use.
 *
 * A driver is the protocol-specific half of the feature. `vnc` uses the RFB client over an SSH direct-tcpip channel to
 * the host's loopback. A non-VNC provider (screenshot + input scripts, for Hyper-V) implements the same interface and
 * is selected by `endpoint.protocol`; the MCP tools and the page need no change beyond their protocol-specific rendering.
 */
import type { ClientChannel } from 'ssh2';
import { sshPool, loadServerTarget } from '@/lib/ssh/connection-pool';
import { RfbClient, type Screenshot, type MouseButton } from './rfb';
import { parseKeyCombo } from './keysym';
import type { VkEvent } from './vk';
import { idleTimeoutMs } from './session';
import type { DisplayEndpoint } from './endpoint';
import { SnapshotDriver } from './snapshot-driver';

export interface DisplayDriver {
  readonly protocol: string;
  readonly closed: boolean;
  screenshot(maxWidth?: number): Promise<Screenshot>;
  click(x: number, y: number, button?: MouseButton, double?: boolean): Promise<void>;
  move(x: number, y: number): Promise<void>;
  scroll(x: number, y: number, dy: number): Promise<void>;
  type(text: string): Promise<void>;
  key(keys: string): Promise<void>;
  /** Snapshot consoles can send a prepared VK sequence from the page or a text batch. */
  keyseq?(events: VkEvent[]): Promise<void>;
  /** The browser console's toolbar; VNC sends the same combination. */
  ctrlAltDel(): Promise<void>;
  /** Raw keyboard capture from the browser; snapshot providers implement it. */
  vk?(vk: number, down: boolean): Promise<void>;
  close(): void;
}

export class VncDriver implements DisplayDriver {
  readonly protocol = 'vnc';

  private constructor(private readonly rfb: RfbClient, private readonly channel: ClientChannel) {}

  static async open(opts: { serverId: string; host: string; port: number; password?: string }): Promise<VncDriver> {
    const target = await loadServerTarget(opts.serverId);
    const client = await sshPool.getConnection(opts.serverId, target.config);
    const channel = await new Promise<ClientChannel>((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, opts.host, opts.port, (err, stream) => (err ? reject(err) : resolve(stream)));
    });
    const rfb = new RfbClient(channel, { password: opts.password, timeoutMs: 15_000 });
    try {
      await rfb.connect();
    } catch (err) {
      try { channel.close(); } catch { /* ignore */ }
      throw err;
    }
    return new VncDriver(rfb, channel);
  }

  get closed(): boolean { return this.rfb.closed; }

  screenshot(maxWidth?: number): Promise<Screenshot> { return this.rfb.screenshot(maxWidth); }
  click(x: number, y: number, button: MouseButton = 'left', double = false): Promise<void> {
    const p = this.rfb.scaleFromImage(x, y);
    return this.rfb.click(p.x, p.y, button, double);
  }
  move(x: number, y: number): Promise<void> {
    const p = this.rfb.scaleFromImage(x, y);
    return this.rfb.move(p.x, p.y);
  }
  scroll(x: number, y: number, dy: number): Promise<void> {
    const p = this.rfb.scaleFromImage(x, y);
    return this.rfb.scroll(p.x, p.y, dy);
  }
  type(text: string): Promise<void> { return this.rfb.typeText(text); }
  key(keys: string): Promise<void> { return this.rfb.pressCombo(parseKeyCombo(keys)); }
  ctrlAltDel(): Promise<void> { return this.key('ctrl+alt+delete'); }

  close(): void {
    void this.rfb.close();
    try { this.channel.close(); } catch { /* ignore */ }
  }
}

export type DriverFactory = (endpoint: DisplayEndpoint, serverId: string, vmId: string) => Promise<DisplayDriver>;

async function defaultFactory(endpoint: DisplayEndpoint, serverId: string, vmId: string): Promise<DisplayDriver> {
  if (endpoint.protocol === 'snapshot') return SnapshotDriver.open({ serverId, vmId, endpoint });
  if (endpoint.protocol !== 'vnc') {
    throw new Error(`The "${endpoint.protocol}" display type is not supported by this Bosun yet.`);
  }
  if (!endpoint.port) throw new Error('The VNC display did not report a port.');
  return VncDriver.open({ serverId, host: endpoint.host ?? '127.0.0.1', port: endpoint.port, password: endpoint.password });
}

function endpointCacheKey(endpoint: DisplayEndpoint): string {
  if (endpoint.protocol === 'snapshot') {
    return `snapshot:${endpoint.widgetType ?? ''}:${endpoint.actionId ?? ''}:${endpoint.screenshot ?? ''}:${endpoint.input ?? ''}`;
  }
  return `${endpoint.protocol}://${endpoint.host}:${endpoint.port}`;
}

interface CacheEntry { driver: DisplayDriver; endpoint: string; timer: NodeJS.Timeout }

export interface DriverRequest {
  principal: string;
  serverId: string;
  vmId: string;
  endpoint: DisplayEndpoint;
}

export class DisplayManager {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly factory: DriverFactory = defaultFactory, private readonly idleMs = idleTimeoutMs()) {}

  private key(req: Pick<DriverRequest, 'principal' | 'serverId' | 'vmId'>): string {
    return `${req.principal}|${req.serverId}|${req.vmId}`;
  }

  /** The live driver for this target, reusing the connection when the endpoint has not changed. */
  async driver(req: DriverRequest): Promise<DisplayDriver> {
    const key = this.key(req);
    const endpointKey = endpointCacheKey(req.endpoint);
    const hit = this.cache.get(key);
    if (hit && hit.endpoint === endpointKey && !hit.driver.closed) {
      this.touch(key, hit);
      return hit.driver;
    }
    if (hit) this.drop(key);
    const driver = await this.factory(req.endpoint, req.serverId, req.vmId);
    const entry: CacheEntry = { driver, endpoint: endpointKey, timer: this.timerFor(key) };
    this.cache.set(key, entry);
    return driver;
  }

  private timerFor(key: string): NodeJS.Timeout {
    const timer = setTimeout(() => this.drop(key), this.idleMs);
    timer.unref?.();
    return timer;
  }

  private touch(key: string, entry: CacheEntry): void {
    clearTimeout(entry.timer);
    entry.timer = this.timerFor(key);
  }

  private drop(key: string): void {
    const entry = this.cache.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.cache.delete(key);
    try { entry.driver.close(); } catch { /* ignore */ }
  }

  /** Close one target's connection (tests and explicit shutdowns). */
  close(principal: string, serverId: string, vmId: string): void {
    this.drop(this.key({ principal, serverId, vmId }));
  }

  closeAll(): void {
    for (const key of Array.from(this.cache.keys())) this.drop(key);
  }

  get size(): number { return this.cache.size; }
}

const g = globalThis as unknown as { __bosunDisplayManager?: DisplayManager };

export function getDisplayManager(): DisplayManager {
  return g.__bosunDisplayManager ?? (g.__bosunDisplayManager = new DisplayManager());
}

export function setDisplayManagerForTests(manager: DisplayManager | null): void {
  if (manager) g.__bosunDisplayManager = manager;
  else delete g.__bosunDisplayManager;
}
