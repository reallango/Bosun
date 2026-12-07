import { communityAppsProvider } from './community-provider';
import { githubProvider } from './github';
import type { AppSourceProvider } from './provider';

let providers: AppSourceProvider[] | null = null;

/** Every source Bosun offers, in the order the picker lists them. */
export function appSourceProviders(): AppSourceProvider[] {
  if (!providers) providers = [communityAppsProvider(), githubProvider()];
  return providers;
}

export function appSourceProvider(id: string): AppSourceProvider | undefined {
  return appSourceProviders().find(p => p.id === id);
}

/** For tests: replace the sources. */
export function setAppSourceProviders(list: AppSourceProvider[] | null): void { providers = list; }
