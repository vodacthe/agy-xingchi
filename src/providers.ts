/** Minimal provider definitions focused on XingchiAPI and compatible formats. */
export type ApiFormat = 'openai' | 'responses' | 'anthropic';

export interface ProviderPreset {
  id: string;
  label: string;
  defaultUrl: string;
  apiFormat: ApiFormat;
  keyRequired: boolean;
}

export const PROVIDERS: readonly ProviderPreset[] = [
  {
    id: 'xingchi',
    label: 'XingchiAPI',
    defaultUrl: 'https://api.xingchiapi.com/v1',
    apiFormat: 'responses',
    keyRequired: true,
  },
  {
    id: 'beeknoee',
    label: 'Beeknoee',
    defaultUrl: 'https://platform.beeknoee.com/v1',
    apiFormat: 'openai',
    keyRequired: true,
  },
  {
    id: 'custom',
    label: 'Custom endpoint',
    defaultUrl: '',
    apiFormat: 'openai',
    keyRequired: false,
  },
];

export function getProvider(id: string): ProviderPreset | undefined {
  return PROVIDERS.find((provider) => provider.id === id);
}

export function resolveApiFormat(provider: string, override?: ApiFormat): ApiFormat {
  if (override) return override;
  return getProvider(provider)?.apiFormat || 'openai';
}
