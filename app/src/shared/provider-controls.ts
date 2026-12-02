export type ProviderSelection = { model?: string; effort?: string };

export type ProviderModel = {
  id: string;
  label: string;
  isDefault: boolean;
  defaultEffort?: string;
  supportsImages?: boolean;
  efforts: { id: string; description: string }[];
};

export type ProviderContextUsage = { usedTokens: number; contextWindow: number };

export type ProviderRateLimitWindow = {
  usedPercent: number;
  windowDurationMins?: number;
  resetsAt?: number;
};

export type ProviderRateLimits = {
  primary?: ProviderRateLimitWindow;
  secondary?: ProviderRateLimitWindow;
};

export type ProviderControls = { models: ProviderModel[]; rateLimits?: ProviderRateLimits };
