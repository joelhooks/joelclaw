/**
 * Headers for direct calls to Inngest's HTTP API (`/v0/gql`).
 *
 * When the API sits behind a proxy that requires `X-Inngest-Proxy-Token`,
 * set `INNGEST_PROXY_TOKEN`. Unset or empty sends no extra header. The token
 * is read at call time so a rotated lease applies without a restart.
 * This never touches the SDK's own signing-key auth.
 */
export function inngestGqlHeaders(): Record<string, string> {
  const token = process.env.INNGEST_PROXY_TOKEN;
  return {
    "Content-Type": "application/json",
    ...(token ? { "X-Inngest-Proxy-Token": token } : {}),
  };
}
