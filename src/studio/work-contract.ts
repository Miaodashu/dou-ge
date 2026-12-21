export const WORK_FORMAT = "douge/1";
export const LIBRARY_FORMAT = "douge-library/1";

export function unpackWorkDocument(value: unknown) {
  if (
    value && typeof value === "object" &&
    "format" in value && value.format === LIBRARY_FORMAT &&
    "works" in value && Array.isArray(value.works)
  )
    return { kind: "library" as const, items: value.works as unknown[] };
  return { kind: "work" as const, item: value };
}

export function packWorkLibrary<T>(works: T[]) {
  return { format: LIBRARY_FORMAT, works };
}
