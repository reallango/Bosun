/**
 * Which provisioning implementation the routes use.
 *
 * `legacy` is the default and the oracle until phase 7. `package` runs the steps from the OS package. The value
 * lives in `app_config` (`os.provisioning_mode`), is read on every request, and an unknown value falls back to
 * legacy so a bad write can never change how a host is provisioned by accident.
 */
import { getConfig, setConfig } from '@/lib/db/migrations';
import { findAdapter } from './registry';
import type { ProvisioningManifest } from './provision-render';

export type ProvisioningMode = 'legacy' | 'package';

export const PROVISIONING_MODE_KEY = 'os.provisioning_mode';
export const DEFAULT_PROVISIONING_MODE: ProvisioningMode = 'legacy';
export const PROVISIONING_MODES: ProvisioningMode[] = ['legacy', 'package'];

/** The mode a stored value names; anything other than exactly `package` is legacy. */
export function provisioningModeFromConfig(value: unknown): ProvisioningMode {
  return value === 'package' ? 'package' : 'legacy';
}

/** Read the mode for this request. A database error also means legacy (never fail into an untested path). */
export async function getProvisioningMode(): Promise<ProvisioningMode> {
  try {
    return provisioningModeFromConfig(await getConfig(PROVISIONING_MODE_KEY));
  } catch {
    return DEFAULT_PROVISIONING_MODE;
  }
}

/**
 * Whether the OS package for a platform can only be provisioned by the package path: it declares
 * `provisioning.serviceAccount.adminAccount`, so the privileged account is the administrator login itself and the
 * legacy path (which creates a separate service account) would do the wrong thing on that host.
 */
export function packageOnlyProvisioning(platform: string | null | undefined): boolean {
  const manifest = findAdapter(platform)?.manifest as { provisioning?: ProvisioningManifest } | undefined;
  return manifest?.provisioning?.serviceAccount?.adminAccount === true;
}

/**
 * The mode a request for this platform uses: `package` when the administrator chose it, or when the platform's
 * package cannot be provisioned any other way. Every other platform follows the stored mode exactly as before.
 */
export async function provisioningModeFor(platform: string | null | undefined): Promise<ProvisioningMode> {
  if (packageOnlyProvisioning(platform)) return 'package';
  return getProvisioningMode();
}

export async function setProvisioningMode(mode: ProvisioningMode): Promise<void> {
  await setConfig(PROVISIONING_MODE_KEY, mode);
}
