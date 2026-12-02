/** Only trusted provider/transport failures qualify. Invalid tokens, signatures,
 * subjects and claims must continue down the definitive-denial path. */
export function identityUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const response = error.cause instanceof Response
    ? error.cause
    : "response" in error && error.response instanceof Response ? error.response : null;
  if (response) {
    return response.status === 408 || response.status === 429 || response.status >= 500;
  }
  if (["AUTH_BACKEND_UNAVAILABLE", "IDENTITY_UNAVAILABLE", "DIRECTORY_PROOF_TIMEOUT"].includes(error.message)
      || error.name === "TimeoutError") return true;
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string" && [
    "OAUTH_TIMEOUT", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND",
    "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  ].includes(code)) return true;
  return error.cause instanceof Error && error.cause !== error && identityUnavailable(error.cause);
}
