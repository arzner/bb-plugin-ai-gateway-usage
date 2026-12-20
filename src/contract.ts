import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const usagePlanSchema = z.object({
  id: z.string().min(1),
  multiplier: z.number().int().positive().nullable(),
});

const baseUsageFields = {
  plan: usagePlanSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

export const usageWindowKindSchema = z.enum([
  "five-hour",
  "daily",
  "weekly",
  "custom",
]);

export const usageWindowCostSchema = z.object({
  usedUsdCents: z.number().nonnegative(),
  limitUsdCents: z.number().positive(),
});

export const usageWindowSchema = z.object({
  kind: usageWindowKindSchema.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: usageWindowCostSchema.nullable(),
});

export const usageMeasurementStateSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    ...baseUsageFields,
    windows: z.array(usageWindowSchema),
  }),
  z.object({
    status: z.literal("not_installed"),
    ...baseUsageFields,
  }),
  z.object({
    status: z.literal("unauthenticated"),
    ...baseUsageFields,
  }),
  z.object({
    status: z.literal("expired"),
    ...baseUsageFields,
  }),
  z.object({
    status: z.literal("error"),
    ...baseUsageFields,
    message: z.string(),
  }),
]);

export const accountKeySchema = z.string().min(1).nullable().default(null);

export const usageResourceScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shared") }),
  z.object({
    kind: z.literal("host"),
    hostId: z.string().min(1),
    hostName: z.string().min(1),
  }),
]);

export const usageResourceSchema = z.object({
  accountKey: accountKeySchema,
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: usageResourceScopeSchema,
});

export const providerUsageV1Contract = defineRpcContract({
  "provider-usage.v1.listResources": {
    input: z.object({}),
    output: z.object({
      label: z.string().min(1).optional(),
      resources: z.array(usageResourceSchema),
    }),
  },
  "provider-usage.v1.getResource": {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: z.object({
      accountKey: accountKeySchema,
      observedAt: z.number().int().nonnegative().nullable(),
      usage: usageMeasurementStateSchema,
    }),
  },
});

export type UsageWindowKind = z.infer<typeof usageWindowKindSchema>;
export type UsageWindowCost = z.infer<typeof usageWindowCostSchema>;
export type UsageWindow = z.infer<typeof usageWindowSchema>;
export type UsageMeasurementState = z.infer<typeof usageMeasurementStateSchema>;
export type UsageResource = z.infer<typeof usageResourceSchema>;
export type ListResourcesOutput = z.infer<
  typeof providerUsageV1Contract["provider-usage.v1.listResources"]["output"]
>;
export type GetResourceOutput = z.infer<
  typeof providerUsageV1Contract["provider-usage.v1.getResource"]["output"]
>;
