import { z } from "zod";

const omniRouteTokensSchema = z.object({
  input: z.number().finite().nonnegative().optional(),
  output: z.number().finite().nonnegative().optional(),
  cacheRead: z.number().finite().nonnegative().optional(),
  cacheCreation: z.number().finite().nonnegative().optional(),
  reasoning: z.number().finite().nonnegative().optional(),
  total: z.number().finite().nonnegative().optional(),
});

const omniRoutePeriodUsageSchema = z.object({
  periodStartAt: z.string().nullable().optional(),
  resetAt: z.string().nullable().optional(),
  costUsd: z.number().finite().nonnegative().nullable().optional(),
  listPriceUsd: z.number().finite().nonnegative().nullable().optional(),
  requests: z.number().finite().nonnegative().optional(),
  // Requests whose price is unknown: when positive, costUsd/listPriceUsd only
  // cover the priced requests and are a lower bound.
  unpricedRequests: z.number().finite().nonnegative().optional(),
  tokens: omniRouteTokensSchema.optional(),
});

const omniRouteCostSummarySchema = z.object({
  period: z.string().optional(),
  currency: z.string().optional(),
  usedUsd: z.number().finite().nonnegative().nullable().optional(),
  limitUsd: z.number().finite().nonnegative().nullable().optional(),
  remainingUsd: z.number().finite().nullable().optional(),
  usedPercent: z.number().finite().nonnegative().nullable().optional(),
  resetAt: z.string().nullable().optional(),
  listPriceUsd: z.number().finite().nonnegative().nullable().optional(),
});

const omniRouteLimitScopeSchema = z.object({
  type: z.string().min(1),
  value: z.string().nullable().optional(),
});

export const omniRouteLimitEntrySchema = z.object({
  id: z.string().min(1).optional(),
  source: z.string().optional(),
  metric: z.string().min(1),
  tokenMetric: z.string().min(1).optional(),
  scope: omniRouteLimitScopeSchema.nullable().optional(),
  window: z.string().min(1),
  limit: z.number().finite().nonnegative(),
  used: z.number().finite().nonnegative(),
  utilization: z.number().finite().nonnegative().optional(),
  exceeded: z.boolean().optional(),
  resetAt: z.string().nullable().optional(),
});

export const omniRouteQuotaEntrySchema = z
  .object({
    usedPercentage: z.number().finite().nonnegative().optional(),
    // A remaining share outside 0..100 is a broken reading, not free quota.
    remainingPercentage: z.number().finite().min(0).max(100).optional(),
    used: z.number().finite().nonnegative().optional(),
    total: z.number().finite().nonnegative().optional(),
    resetAt: z.string().nullable().optional(),
  })
  .refine(
    (entry) =>
      typeof entry.usedPercentage === "number" ||
      typeof entry.remainingPercentage === "number" ||
      (typeof entry.used === "number" &&
        typeof entry.total === "number" &&
        entry.total > 0),
    "Quota entry must provide usedPercentage, remainingPercentage, or used/total",
  );

export const omniRouteAccountQuotaSchema = z.object({
  provider: z.string().min(1),
  connectionId: z.string().optional(),
  label: z.string().nullable().optional(),
  available: z.boolean().optional(),
  reason: z.string().nullable().optional(),
  stale: z.boolean().optional(),
  fetchedAt: z.string().nullable().optional(),
  plan: z
    .union([z.string(), z.number().finite(), z.boolean()])
    .nullable()
    .optional(),
  quotas: z.record(z.string(), omniRouteQuotaEntrySchema).nullable().optional(),
});

export const omniRouteStatusResponseSchema = z
  .object({
    apiKey: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
      })
      .optional(),
    usage: z
      .object({
        cost: omniRouteCostSummarySchema.optional(),
        daily: omniRoutePeriodUsageSchema.optional(),
        weekly: omniRoutePeriodUsageSchema.optional(),
      })
      .optional(),
    limits: z.array(omniRouteLimitEntrySchema).optional(),
    accountQuotas: z.array(omniRouteAccountQuotaSchema).optional(),
  })
  .refine(
    (value) =>
      value.apiKey !== undefined ||
      value.usage !== undefined ||
      value.limits !== undefined ||
      value.accountQuotas !== undefined,
    "Unexpected OmniRoute /v1/me/status payload",
  );

export type OmniRoutePlanValue = string | number | boolean | null;
export type OmniRouteStatusResponse = z.infer<
  typeof omniRouteStatusResponseSchema
>;
export type OmniRouteAccountQuota = z.infer<typeof omniRouteAccountQuotaSchema>;
export type OmniRouteLimitEntry = z.infer<typeof omniRouteLimitEntrySchema>;
export type OmniRouteQuotaEntry = z.infer<typeof omniRouteQuotaEntrySchema>;

const omniRouteModelWindowSchema = z.object({
  id: z.string().optional(),
  label: z.string().min(1),
  usedPercent: z.number().finite().nonnegative(),
  resetAt: z.string().nullable().optional(),
  window: z.string().optional(),
  kind: z.string().optional(),
});

const omniRoutePoolDimensionSchema = z.object({
  id: z.string().optional(),
  key: z.string().optional(),
  name: z.string().optional(),
  label: z.string().optional(),
  window: z.string().optional(),
  unit: z.string().optional(),
  account: z
    .object({
      usedPercent: z.number().finite().nonnegative().optional(),
      resetAt: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  yourShare: z
    .object({
      status: z.string().optional(),
      fairShare: z.number().finite().nonnegative().nullable().optional(),
      consumed: z.number().finite().nonnegative().nullable().optional(),
      remaining: z.number().finite().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const omniRoutePoolAccountSchema = z.object({
  connectionId: z.string().optional(),
  provider: z.string().optional(),
  slot: z.union([z.number().int().nonnegative(), z.string().min(1)]).optional(),
  label: z.string().nullable().optional(),
  modelWindows: z
    .object({
      windows: z.array(omniRouteModelWindowSchema).optional(),
    })
    .nullable()
    .optional(),
  dimensions: z.array(omniRoutePoolDimensionSchema).optional(),
});

const omniRoutePoolSchema = z.object({
  id: z.string().optional(),
  ref: z.string().optional(),
  name: z.string().optional(),
  weight: z.number().finite().nonnegative().optional(),
  cap: z
    .object({
      unit: z.string(),
      value: z.number().finite().positive(),
    })
    .nullable()
    .optional(),
  accounts: z.array(omniRoutePoolAccountSchema).optional(),
});

export const omniRouteQuotaResponseSchema = z.object({
  pools: z.array(omniRoutePoolSchema),
});

export type OmniRouteQuotaResponse = z.infer<
  typeof omniRouteQuotaResponseSchema
>;
