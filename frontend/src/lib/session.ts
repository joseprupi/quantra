/**
 * Who is using the portal, and what every API call carries to say so.
 *
 * The portal runs single-user: there is no login screen and one implicit
 * user. The orchestrator resolves every request to that user, so API calls
 * carry no credentials.
 *
 * This module is the one place a future login would attach: `getAuthHeaders`
 * would return the credential header for the signed-in user and
 * `currentUser` would return that user. Nothing else in the portal reads or
 * sends credentials.
 */

export interface SessionUser {
  uid: string;
  email: string;
  displayName: string;
}

/** The implicit single user (matches the orchestrator's single-user principal). */
export const IMPLICIT_USER: SessionUser = {
  uid: 'dev-user',
  email: 'dev@quantra.local',
  displayName: 'Local user',
};

/** The user the portal acts for. */
export function currentUser(): SessionUser {
  return IMPLICIT_USER;
}

/** Credential headers for an API call. Single-user: none. */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  return {};
}
