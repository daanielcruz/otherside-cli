/** A tool's parameters as its input schema declares them: name, type, description and whether required. */
export function schemaProperties(
  schema: Record<string, unknown>,
): { name: string; type: string; description: string; required: boolean }[] {
  const rawProperties = schema.properties;
  const properties =
    rawProperties && typeof rawProperties === "object" && !Array.isArray(rawProperties)
      ? (rawProperties as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema.required)
    ? new Set(schema.required.filter((entry): entry is string => typeof entry === "string"))
    : new Set<string>();
  return Object.entries(properties).map(([name, value]) => {
    const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    return {
      name,
      type: propertyType(record.type),
      description: typeof record.description === "string" ? record.description : "",
      required: required.has(name),
    };
  });
}

function propertyType(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string").join(" | ");
  return "unknown";
}
