import { Provider } from './types';

export function blockedSourceDomains(providers: Provider[], testedProviderId?: string) {
  return [...new Set(providers
    .filter(provider => !provider.enabled && provider.id !== testedProviderId)
    .flatMap(provider => provider.domains)
    .map(domain => domain.toLowerCase().trim().replace(/\.$/, ''))
    .filter(Boolean))];
}

export function requireEnabledSource(hostname: string, blockedDomains: readonly string[]) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (blockedDomains.some(domain => host === domain || host.endsWith('.' + domain))) {
    throw new Error('SOURCE_DISABLED');
  }
}
