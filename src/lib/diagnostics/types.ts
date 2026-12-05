/** The sanitized diagnostics a bug report may carry. Shared by the server route and the dialog. */
export type DiagnosticsLevel = 'basic' | 'full';

export interface BosunDiagnostics {
  version: string;
  commit: string;
  channel: string;
  /** The image tag this build's commit publishes as (`sha-<7>`), or "unknown". */
  imageTag: string;
  /** Uptime of this web process, in seconds. */
  uptimeSec: number;
  nodeVersion: string;
  platform: string;
  arch: string;
  /** Highest applied migration. */
  schemaVersion: number;
  widgetApiLevel: number;
}

export interface ClusterNodeDiagnostics {
  /** `node 1 (this)`, `node 2`, ...: never the node's id, which is usually a hostname. */
  label: string;
  version: string;
  commit: string;
  apiLevel: number | null;
}

export interface ClusterDiagnostics {
  nodeCount: number;
  /** Whether the node that answered this request is the leader. */
  leader: boolean;
  nodes: ClusterNodeDiagnostics[];
  mixedVersions: boolean;
  update: { kind: string; from: string | null; to: string } | null;
}

export interface ServerDiagnostics {
  total: number;
  online: number;
  offline: number;
  linux: number;
  windows: number;
  /** Every platform id that appears on a host -> count, including ids with no installed OS package. */
  platforms: Record<string, number>;
  /** "Ubuntu 24.04" -> count, most common first. */
  os: { label: string; count: number }[];
  dockerHosts: number;
}

export interface WidgetPackageDiagnostics {
  id: string;
  version: string;
  source: 'builtin' | 'repository' | 'custom';
}

export interface WidgetDiagnostics {
  packages: WidgetPackageDiagnostics[];
  /** Never the repository URL. */
  repository: 'default' | 'other repository';
  channel: 'Stable' | 'Dev' | 'custom';
  /** Installed packages that need a newer Bosun (widget API level). */
  blocked: string[];
}

export interface PageWidgetDiagnostics {
  type: string;
  version: string;
}

export interface DiagnosticsReport {
  level: DiagnosticsLevel;
  generatedAt: string;
  bosun: BosunDiagnostics;
  /** Versions of the widget types the current page shows (any signed-in user). */
  pageWidgets: PageWidgetDiagnostics[];
  cluster?: ClusterDiagnostics;
  servers?: ServerDiagnostics;
  widgets?: WidgetDiagnostics;
  /** The last few scrubbed `console.error` lines (Full access only). */
  serverErrors?: string[];
}
