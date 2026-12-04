import { z } from "zod";

/**
 * Tool Schema Validation SDK (TASK-SDK-TOOL-002)
 *
 * Provides runtime schema verification for tool input arguments,
 * returning structured validation outcomes and readable error messages.
 */

export interface ValidationResult<T> {
  success: boolean;
  data?: T | undefined;
  errors?: string[] | undefined;
}

export function validateParameters<T>(
  schema: z.ZodType<T>,
  params: unknown
): ValidationResult<T> {
  const result = schema.safeParse(params);
  if (result.success) {
    return {
      success: true,
      data: result.data,
    };
  }

  const errors = result.error.errors.map(
    (err) => `${err.path.join(".") || "root"}: ${err.message}`
  );

  return {
    success: false,
    errors,
  };
}
