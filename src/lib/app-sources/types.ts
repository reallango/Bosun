/**
 * App sources: a source (Unraid's Community Apps feed, a GitHub repository, ...) describes an app in its own format; this
 * module turns every format into one neutral `AppRecord` and then into the same `{fill, errors, notes}` shape the Docker
 * widget's `convert` action returns, so the New container form can be filled from it and then validates and creates exactly
 * as it does for a hand-typed container. Nothing here knows about Unraid hosts: Unraid's labels and template file are added
 * by the Docker package when the host it runs on is Unraid. Pure functions, no I/O.
 */

export interface AppPort { name: string; container: string; host: string; protocol: 'tcp' | 'udp'; description: string; default?: string }
export interface AppPath { name: string; container: string; host: string; mode: 'rw' | 'ro'; description: string; required: boolean; default?: string }
export interface AppVariable { name: string; key: string; value: string; description: string; required: boolean; mask: boolean; default?: string }
export interface AppLabel { key: string; value: string }
export interface AppDevice { name: string; path: string }

/** One app, as every source describes it once converted. */
export interface AppRecord {
  /** The source that made it ("community-apps", "github", ...) and its id for the app inside that source. */
  source: string;
  id: string;
  name: string;
  image: string;
  overview: string;
  categories: string[];
  icon: string;
  /** A link template as the source gives it (Community Apps uses http://[IP]:[PORT:8080]/). */
  webui: string;
  support: string;
  /** The app's own image registry page (Community Apps `Registry`), when the source has one. */
  registry?: string;
  /** The app's own template file (Community Apps `TemplateURL`), when the source has one. */
  templateUrl?: string;
  /** bridge, host, none, or a network name of the source's own host that this host may not have. */
  network: string;
  privileged: boolean;
  ports: AppPort[];
  paths: AppPath[];
  variables: AppVariable[];
  labels: AppLabel[];
  devices: AppDevice[];
  /** Raw `docker run` options the source asks for (Community Apps ExtraParams) and the arguments after the image. */
  extraParams: string;
  postArgs: string;
  /** Things the source's own converter could not carry over (shown to the person with the other notes). */
  notes?: string[];
  /** Restart policy when the source states one (compose); otherwise unless-stopped. */
  restart?: 'no' | 'always' | 'unless-stopped' | 'on-failure';
}

/** A search result: enough to list and filter without fetching the whole record. */
export interface AppSummary {
  source: string;
  id: string;
  name: string;
  image: string;
  overview: string;
  categories: string[];
  icon: string;
  author: string;
  /** Pulls or stars, whichever the source has, for ordering; 0 when it has none. */
  popularity: number;
  /** Unix seconds of the last update, 0 when unknown. */
  updated: number;
}

export type RiskKind = 'privileged' | 'host_network' | 'host_pid' | 'host_ipc' | 'capability' | 'device' | 'security_opt' | 'sysctl' | 'docker_socket' | 'host_path';
/** Something the Docker package refuses unless the person has the elevated permission; shown before install. */
export interface Risk { kind: RiskKind; text: string }

/** The shape of the Docker widget's `convert` action: exactly the keys of the settings table in docs/plans/docker-manager.md. */
export interface FillResult {
  fill: Record<string, string | string[]>;
  errors: string[];
  notes: string[];
  risks: Risk[];
}

export interface ConvertOptions {
  /** The container name; defaults to the app name lower-cased. */
  name?: string;
  /** What the target host is: on a host that is not Unraid, an Unraid appdata share path is moved to /opt/appdata. */
  hostIsUnraid?: boolean;
  /** Keep the optional mounts that give the container the Docker socket or a sensitive host folder. Off by default: they are left out and named in the notes. */
  includeRisky?: boolean;
}
