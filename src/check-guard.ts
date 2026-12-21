import { CheckNameCollisionError } from "./types.js";

export function validateCheckNames(
  requiredCheckNames: readonly string[],
  manualWorkflowJobNames: readonly string[],
): void {
  const normalizedManual = new Set(
    manualWorkflowJobNames.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0),
  );

  const collisions: string[] = [];
  const seen = new Set<string>();

  for (const rawName of requiredCheckNames) {
    const normalized = rawName.trim().toLowerCase();
    if (normalized.length === 0) {
      continue;
    }
    if (normalizedManual.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      collisions.push(normalized);
    }
  }

  if (collisions.length > 0) {
    throw new CheckNameCollisionError(collisions);
  }
}
