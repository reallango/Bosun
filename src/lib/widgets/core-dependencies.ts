/**
 * Core features that still rely on what a widget package can do, and the one place to change that.
 *
 * The rule is that no core feature may depend on a widget. Self-update and rollback now replace Bosun's own container in
 * core. The entries below are the remaining exceptions: each names the package and capability it needs, the core files
 * that hold the dependency, why moving it into core is not worth it, and the GUI that must name the package to install.
 *
 * Generic surfaces are not dependencies on a package: core runs whatever data, actions, setup, schedules, screens or
 * collectors the user installed. Only the places where core itself asks for a package capability are listed here.
 *
 * `guard-rails.test.ts` scans core for the markers below and fails when a file uses one without being on this list.
 */
export interface CoreWidgetDependency {
  id: string;
  /** The user-facing feature that needs the package. */
  feature: string;
  /** The package that provides the capability, as its manifest displays it. */
  package: { name: string };
  /** What core uses from the package. */
  capability: string;
  /** Core source files that hold the dependency. */
  files: string[];
  /** Text that marks the dependency in those files. */
  markers: string[];
  /** Why this stays a dependency instead of moving into core. */
  reason: string;
  /** The GUI component that names the package and keeps the feature disabled until it is installed. */
  gui: string;
}

export const WIDGETS_SETTINGS_PATH = '/settings/widgets';

export const STACK_WIDGET = { name: 'Docker Containers', install: WIDGETS_SETTINGS_PATH };

export const CORE_WIDGET_DEPENDENCIES: CoreWidgetDependency[] = [
  {
    id: 'portainer-import',
    feature: 'Import stacks from Portainer and detach them',
    package: { name: STACK_WIDGET.name },
    capability: 'A package that declares the stacks spec (list, deploy, deployLater, guard, export) and the stack_detach_up action',
    files: ['src/lib/portainer/import.ts', 'src/lib/portainer/self-import.ts'],
    markers: ['stackManager(', 'spec.stacks'],
    reason: 'The import rebuilds or copies a compose file and deploys it through the package that owns stack files; moving it into core would duplicate the stack file format and deployment engine.',
    gui: 'PortainerImportCard',
  },
  {
    id: 'deploy-bosun',
    feature: 'Deploy Bosun to a managed server',
    package: { name: STACK_WIDGET.name },
    capability: 'A package that declares stacks.deploy',
    files: ['src/lib/servers/deploy-bosun.ts'],
    markers: ['stackManager(', 'spec.stacks'],
    reason: 'Deploying Bosun is deploying a Compose stack; the package writes and starts it. Core still decides the image, ports and cluster join.',
    gui: 'ServerSetupCard',
  },
  {
    id: 'container-exec',
    feature: 'MCP container_exec and container terminals',
    package: { name: STACK_WIDGET.name },
    capability: 'The container shell permission the package registers',
    files: ['src/lib/exec/container-permission.ts', 'src/lib/mcp/host-tools.ts', 'src/lib/access/requests.ts'],
    markers: ['CONTAINER_SHELL_PERMISSION'],
    reason: 'The permission is registered by the package; core names it once so the MCP container tools are gated exactly like the package terminal. Without the package the permission does not exist and the tools are denied.',
    gui: 'ApiAccessPage',
  },
];

export const dependencyFor = (id: string): CoreWidgetDependency => {
  const d = CORE_WIDGET_DEPENDENCIES.find(x => x.id === id);
  if (!d) throw new Error(`unknown core widget dependency: ${id}`);
  return d;
};

/** The sentence a GUI shows when a feature's package is not installed. */
export const installWidgetNotice = (d: CoreWidgetDependency): string =>
  `${d.feature} needs the ${d.package.name} widget. Install it under Settings → Widgets; the feature stays disabled until then.`;
