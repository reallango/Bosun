/** The JSON shape of one gate, shared by the API, the dialog and the gates block. */
import type { GateLastResult, GateMode } from './model';

export interface ReachabilityGate {
  id: string;
  server_id: string;
  server_name: string | null;
  widget_type: string;
  resource: { kind: string; name: string };
  /** The first URL, kept for older clients; use `urls`. */
  url: string;
  urls: string[];
  mode: GateMode;
  options: Record<string, string>;
  interval_s: number;
  timeout_s: number;
  fail_after: number;
  recover_after: number;
  accept: string;
  enabled: boolean;
  consecutive_fail: number;
  consecutive_ok: number;
  last_checked_at: string | null;
  last_ok_at: string | null;
  last_result: GateLastResult | null;
  held: boolean;
  held_at: string | null;
  paused_reason: string | null;
  created_by: { type: 'user' | 'api_key'; id: string; name: string };
  created_at: string;
  updated_at: string;
  /** The caller holds the stop action's permission for this resource. */
  can_manage: boolean;
}
