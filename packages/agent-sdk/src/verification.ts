import { z } from "zod";

/**
 * Agent Verification SDK (TASK-SDK-AGENT-006)
 *
 * Provides self-verification contracts and assertion runners for agents
 * to validate work before reporting completion.
 */

export const assertionSeveritySchema = z.enum(["error", "warning"]);
export type AssertionSeverity = z.infer<typeof assertionSeveritySchema>;

export interface DiagnosticItem {
  id: string;
  name: string;
  severity: AssertionSeverity;
  passed: boolean;
  message?: string | undefined;
  durationMs: number;
}

export interface VerificationResult {
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  diagnostics: DiagnosticItem[];
  durationMs: number;
}

export type AssertionCheckFn = () => Promise<boolean | { passed: boolean; message?: string }> | boolean | { passed: boolean; message?: string };

export interface AssertionDefinition {
  id: string;
  name: string;
  severity: AssertionSeverity;
  check: AssertionCheckFn;
}

export class VerificationContract {
  private assertions: Map<string, AssertionDefinition> = new Map();

  public addAssertion(assertion: AssertionDefinition): void {
    this.assertions.set(assertion.id, assertion);
  }

  public async verifyAll(): Promise<VerificationResult> {
    const startTime = Date.now();
    const diagnostics: DiagnosticItem[] = [];
    let passedCount = 0;
    let failedCount = 0;

    for (const assertion of this.assertions.values()) {
      const checkStart = Date.now();
      let passed = false;
      let message: string | undefined;

      try {
        const res = await assertion.check();
        if (typeof res === "boolean") {
          passed = res;
        } else {
          passed = res.passed;
          message = res.message;
        }
      } catch (err: unknown) {
        passed = false;
        message = err instanceof Error ? err.message : String(err);
      }

      const durationMs = Date.now() - checkStart;
      diagnostics.push({
        id: assertion.id,
        name: assertion.name,
        severity: assertion.severity,
        passed,
        message,
        durationMs,
      });

      if (passed) {
        passedCount++;
      } else {
        failedCount++;
      }
    }

    // Overall contract passes if no error-level assertions failed
    const overallPassed = diagnostics.every((d) => (d.severity === "error" ? d.passed : true));

    return {
      passed: overallPassed,
      totalChecks: diagnostics.length,
      passedChecks: passedCount,
      failedChecks: failedCount,
      diagnostics,
      durationMs: Date.now() - startTime,
    };
  }
}

export function createVerificationContract(): VerificationContract {
  return new VerificationContract();
}
