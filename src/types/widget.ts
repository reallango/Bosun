import type { WidgetLayouts } from './dashboard';

export type WidgetCategory = 'system' | 'docker' | 'gpu' | 'ai' | 'network' | 'utility' | 'advanced' | 'custom';
export type WidgetStorageMode = 'latest_ttl' | 'change_only';

/** Field types a widget can declare in its config schema. */
export type WidgetConfigFieldType = 'string' | 'number' | 'boolean' | 'select' | 'multiselect';

/** One setting rendered in the widget settings dialog, stored in widgets.config. */
export interface WidgetConfigField {
  key: string;
  label: string;
  type: WidgetConfigFieldType;
  description?: string;
  placeholder?: string;
  default?: string | number | boolean;
  options?: string[];
  /** Fill `options` from data Bosun knows about (the settings route resolves `"metrics"` to a server's history). */
  optionsFrom?: 'metrics';
  /** Labels for `options` (Bosun's own "Look" field uses them); an option without one shows its value. */
  optionLabels?: Record<string, string>;
  /** A look's own floor and suggested size (Bosun's "Look" field); the settings dialog applies them. */
  lookSizes?: Record<string, { min?: { w: number; h: number }; mins?: { w: number; h: number }[]; default?: { w: number; h: number } }>;
  /** Changing this setting needs this permission (declared by the package). */
  requires_permission?: string;
  /** Settings that belong together share a heading in the settings dialog ("Camera", "Updates"). */
  group?: string;
}

export interface WidgetDefinition {
  type: string;
  displayName: string;
  description: string;
  icon: string;
  category: WidgetCategory;
  /** Sizes from the package manifest, in its old 24-column units; consumers convert them to fine grid units. */
  defaultSize: { w: number; h: number };
  minSize: { w: number; h: number };
  /** Alternative minimum footprints; `minSize` is the loosest one when this is set. */
  minSizes?: { w: number; h: number }[];
  maxSize?: { w: number; h: number };
  /** Rows to use when the widget is stacked on a phone; without it the 6-24 fine-row clamp applies. */
  phoneHeight?: number;
  refreshInterval: number;
  supportsStream?: boolean;
  // Background polling options
  backgroundPollable?: boolean;
  defaultPollInterval?: number;  // seconds
  defaultTTL?: number;        // seconds
  storageMode?: WidgetStorageMode;
  /** Id of the widget package that provides this type (database-defined types only). */
  packageId?: string;
  /** Database-defined (custom_widgets) rather than compiled into the registry. */
  isCustom?: boolean;
  /** Where a package widget comes from: the Bosun repository ("optional") or a zip someone imported ("custom"). */
  origin?: 'optional' | 'custom';
  /** Platform ids this widget supports (level 26; the two booleans below are the built-in aliases, both default to true). */
  supports?: string[];
  supportsLinux?: boolean;
  supportsWindows?: boolean;
  /** Declarative settings rendered in the widget settings dialog. */
  configSchema?: WidgetConfigField[];
}

export interface Widget {
  id: string;
  dashboard_id: string;
  widget_type: string;
  server_id: string;
  server_name?: string;
  server_host?: string;
  title_override: string | null;
  config: Record<string, unknown>;
  /** Fine 48-column grid units (half the old step). */
  grid_x: number;
  grid_y: number;
  grid_w: number;
  grid_h: number;
  grid_min_w: number;
  grid_min_h: number;
  /** Alternative minimum footprints in fine units, as JSON text; null on rows written before options existed. */
  grid_min_sizes?: string | null;
  /** Per-breakpoint layouts other than lg (lg lives in grid_*). */
  layouts?: WidgetLayouts;
  created_at: string;
  updated_at: string;
}

export interface WidgetCreateInput {
  widget_type: string;
  server_id: string;
  config?: Record<string, unknown>;
  title_override?: string;
  grid_x?: number;
  grid_y?: number;
  grid_w?: number;
  grid_h?: number;
}

export interface WidgetProps {
  widgetId: string;
  serverId: string;
  serverName: string;
  config: Record<string, unknown>;
  data: unknown;
  isLoading: boolean;
  error: string | null;
  onConfigChange: (newConfig: Record<string, unknown>) => void;
  onRefresh: () => void;
}

export interface WidgetDataResponse {
  data: unknown;
  cachedAt?: string;
  error?: string;
}