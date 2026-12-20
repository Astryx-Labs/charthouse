import { isDefinedError, ORPCError } from "@orpc/client";

export function isNotFound(err: unknown): boolean {
  return err instanceof ORPCError && err.code === "NOT_FOUND";
}

/** A message safe to show: the contract's typed errors keep theirs, anything else is generic. */
export function errorMessage(err: unknown): string {
  if (err instanceof ORPCError) {
    const status: number = err.status;
    if (status < 500 || isDefinedError(err)) return err.message;
  }
  if (err instanceof TypeError) return "Couldn't reach the API";
  return "Something went wrong";
}
