import type { FastifyError, FastifyInstance } from "fastify";
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from "fastify-type-provider-zod";
import { ZodError } from "zod";
import { ApiError } from "../errors";

/**
 * Maps every failure to the error envelope (docs/api.md #5, #119):
 *   { error: { code, message, details }, request_id }
 * Unexpected errors are logged server-side and never leak internals to the client.
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    void reply.status(404).send({
      error: { code: "NOT_FOUND", message: "The resource was not found.", details: {} },
      request_id: request.id,
    });
  });

  app.setErrorHandler((error: FastifyError | ApiError | ZodError, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message, details: error.details },
        request_id: request.id,
      });
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "The request is invalid.",
          details: {
            location: error.validationContext ?? "body",
            issues: error.validation.map((v) => ({
              path: v.instancePath.replace(/^\//, "").split("/").filter(Boolean),
              message: v.message ?? "invalid",
            })),
          },
        },
        request_id: request.id,
      });
    }

    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "The request is invalid.",
          details: { issues: error.issues.map((i) => ({ path: i.path, message: i.message })) },
        },
        request_id: request.id,
      });
    }

    // Body parser / content-type / payload-size errors from Fastify itself.
    const status = (error as FastifyError).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500 && !isResponseSerializationError(error)) {
      const code = status === 429 ? "RATE_LIMITED" : status === 404 ? "NOT_FOUND" : "VALIDATION_ERROR";
      return reply.status(status === 429 || status === 404 ? status : 400).send({
        error: { code, message: code === "VALIDATION_ERROR" ? "The request is invalid." : error.message, details: {} },
        request_id: request.id,
      });
    }

    request.log.error({ err: error, trace_id: request.traceId }, "unhandled error");
    return reply.status(500).send({
      error: { code: "SERVER_UNAVAILABLE", message: "The server could not complete the request. Try again.", details: {} },
      request_id: request.id,
    });
  });
}
