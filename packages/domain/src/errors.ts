export type DomainErrorCode = "NOT_FOUND" | "INVALID_CHART" | "SOURCE_UNREACHABLE" | "CONFLICT" | "FORBIDDEN";

/** Thrown by domain operations; apps/api maps each code to the contract's typed error. */
export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
