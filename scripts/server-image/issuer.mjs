// Synthetic HTTPS discovery and UserInfo for the image smoke's pre-issued session.
import { createServer } from "node:https";
import { readFileSync } from "node:fs";

const issuer = "https://issuer:8443";
const metadata = {
  issuer,
  userinfo_endpoint: issuer + "/userinfo",
  authorization_endpoint: issuer + "/authorize",
  token_endpoint: issuer + "/token",
  jwks_uri: issuer + "/jwks",
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
};
createServer({
  key: readFileSync("/fixture/key.pem"),
  cert: readFileSync("/fixture/cert.pem"),
}, (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/.well-known/openid-configuration")
    return res.end(JSON.stringify(metadata));
  if (req.url === "/userinfo" && req.headers.authorization === "Bearer image-smoke")
    return res.end(JSON.stringify({ sub: "smoke-reader", groups: ["readers"] }));
  res.writeHead(401);
  res.end("{}");
}).listen(8443);
