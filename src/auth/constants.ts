/**
 * OAuth parameters used by the PlayStation App (Android) client, as documented
 * by the community libraries psn-api (achievements-app/psn-api) and PSNAWP.
 * These identify the public mobile client; they are not user secrets.
 */
export const PSN_AUTH_BASE_URL = "https://ca.account.sony.com/api/authz/v3/oauth";
export const PSN_CLIENT_ID = "09515159-7237-4370-9b40-3806e67c0891";
export const PSN_REDIRECT_URI = "com.scee.psxandroid.scecompcall://redirect";
export const PSN_SCOPE = "psn:mobile.v2.core psn:clientapp";
/** Base64("<client id>:<client secret>") of the public mobile client. */
export const PSN_CLIENT_BASIC_AUTH =
  "MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=";

/** Sony error code returned in the redirect when an NPSSO is expired or invalid. */
export const NPSSO_INVALID_ERROR_CODE = "4165";
