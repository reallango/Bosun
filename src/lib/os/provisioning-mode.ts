/**
 * Which provisioning implementation the routes use.
 *
 * `legacy` is the default and the oracle until phase 7. `package` runs the steps from the OS package. The value
 * lives in `app_config` (`os.provisioning_mode`), is read on every request, and an unknown value falls back to
 * legacy so a bad write can never change how a host is provisioned by accident.
 */
import { getConfig, setConfig } from '@/lib/db/migrations';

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

export async function setProvisioningMode(mode: ProvisioningMode): Promise<void> {
  await setConfig(PROVISIONING_MODE_KEY, mode);
}
