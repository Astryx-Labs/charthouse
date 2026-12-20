"use client";

import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/** Browser-side Better Auth client. Talks to /api/auth on this origin (proxied to the API). */
export const authClient = createAuthClient({
  plugins: [organizationClient()],
});

/**
 * SSO through the API's generic OAuth provider (id "sso"). better-auth 1.7
 * registers generic OAuth providers alongside the social ones, so the social
 * sign-in endpoint starts the flow.
 */
export function signInWithSso(callbackURL: string) {
  // Failures (e.g. no account for that identity: SSO never creates accounts) come back to the sign-in page as ?error=.
  return authClient.signIn.social({ provider: "sso" as never, callbackURL, errorCallbackURL: "/sign-in" });
}
