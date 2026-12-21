/**
 * Preloaded into a spawned bridge (node --require) by startup.test.js: answers
 * every Cognito InitiateAuth call with a sign-in rejection, and logs the auth flow
 * so the test can count sign-in attempts. Other requests pass through.
 *
 * FAKE_COGNITO_REJECTION picks the rejection:
 *   - unset or "wrong-password": "Incorrect username or password."
 *   - "flow-disabled": the client no longer offers USER_PASSWORD_AUTH, as
 *     MyRide's has answered since 2026-12-19.
 */

"use strict";

const REJECTIONS = {
  "wrong-password": { __type: "NotAuthorizedException", message: "Incorrect username or password." },
  "flow-disabled": {
    __type: "InvalidParameterException",
    message: "USER_PASSWORD_AUTH flow not enabled for this client",
  },
};
const rejection = REJECTIONS[process.env.FAKE_COGNITO_REJECTION || "wrong-password"];

const realFetch = globalThis.fetch;

globalThis.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith("https://cognito-idp.")) return realFetch(url, opts);
  const { AuthFlow } = JSON.parse(opts.body);
  console.log(`[fake-cognito] ${AuthFlow}`);
  return new Response(JSON.stringify(rejection), {
    status: 400,
    headers: { "Content-Type": "application/x-amz-json-1.1" },
  });
};
