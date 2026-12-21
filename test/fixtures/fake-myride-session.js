"use strict";

// Exercise real token parsing and hot reload without contacting MyRide.
const { MyRideSignalRClient } = require("../../src/signalr-client");
MyRideSignalRClient.prototype.start = async function () {};

globalThis.fetch = async (url, opts) => {
  if (url.endsWith("/api/student")) return Response.json([]);
  if (!url.startsWith("https://cognito-idp.")) throw new Error("Unexpected request");
  const { AuthParameters } = JSON.parse(opts.body);
  const claims = { exp: Math.floor(Date.now() / 1000) + 3600 };
  if (AuthParameters.REFRESH_TOKEN === "dated") claims.auth_time = 1700000000;
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return Response.json({ AuthenticationResult: { AccessToken: `header.${payload}.signature` } });
};
