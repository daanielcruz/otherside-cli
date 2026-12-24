import { z } from "zod";
import type { HostedSearchSettings } from "@/kernel/std/types/search.ts";

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return (
      value >= "0001-01-01" &&
      Number.isFinite(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "Expected a valid YYYY-MM-DD date");
const domains = z.array(z.string().min(1)).max(5);
const settings = z.strictObject({
  web: z
    .strictObject({
      allowedDomains: domains.optional(),
      excludedDomains: domains.optional(),
    })
    .refine(
      (web) => !web.allowedDomains?.length || !web.excludedDomains?.length,
      "Web search cannot allow and exclude domains together",
    )
    .optional(),
  x: z
    .strictObject({
      fromDate: date.optional(),
      toDate: date.optional(),
    })
    .refine(
      (x) => !x.fromDate || !x.toDate || x.fromDate <= x.toDate,
      "fromDate must be on or before toDate",
    )
    .optional(),
});

export function parseHostedSearchSettings(value: unknown): HostedSearchSettings | undefined {
  if (value === undefined) return undefined;
  return settings.parse(value);
}
