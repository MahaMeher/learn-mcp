import { validateClientIdUrl } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_METADATA_BYTES = 64 * 1024;

/**
 * Create a Workers-safe CIMD metadata fetcher.
 *
 * Security rules:
 * - Only HTTPS URLs on public-routable hosts (validated via validateClientIdUrl).
 * - Only GET and HEAD requests.
 * - Redirects (301, 302, 303, 307, 308, or any 3xx except 304) are refused so a
 *   client_id URL cannot bounce to an internal or unvalidated host.
 * - 304 Not Modified is passed through intact so Better Auth's CIMD cache can
 *   revalidate with If-None-Match.
 */
export function createCimdFetcher(
  fetchImpl: typeof fetch = fetch
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError(`CIMD fetcher only supports GET and HEAD, got ${request.method}`);
    }

    const urlError = validateClientIdUrl(url.href);
    if (urlError !== null) {
      throw new TypeError(`Invalid CIMD metadata URL "${url.href}": ${urlError}`);
    }

    const response = await fetchImpl(request, { redirect: "manual" });

    if (
      REDIRECT_STATUSES.has(response.status) ||
      (response.status >= 300 && response.status < 400 && response.status !== 304)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError(
        `CIMD metadata fetch refused redirect (${response.status}) from "${url.href}"`
      );
    }

    // Pass 304 Not Modified straight through (no body) for ETag revalidation.
    if (response.status === 304) {
      return new Response(null, {
        status: 304,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_METADATA_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError(
        `CIMD metadata response exceeded ${MAX_METADATA_BYTES} bytes`
      );
    }

    const bodyText = await response.text();
    if (new TextEncoder().encode(bodyText).byteLength > MAX_METADATA_BYTES) {
      throw new TypeError(
        `CIMD metadata response exceeded ${MAX_METADATA_BYTES} bytes`
      );
    }

    return new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

export const fetchClientMetadataResource = createCimdFetcher();
