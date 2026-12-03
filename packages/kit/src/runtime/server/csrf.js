import { is_form_content_type, matches_content_type } from '../../utils/http.js';

const mutating_form_methods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// `Sec-Fetch-Mode` values for requests a browser can send cross-site without a
// CORS preflight — top-level navigations (e.g. form submissions) and `no-cors`
// requests (e.g. CSP reports, `<a ping>`, `sendBeacon`)
// https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Mode
const unpreflighted_fetch_modes = new Set(['navigate', 'no-cors']);

/**
 * Returns `true` if a browser could send a cross-site request with this content type
 * without a CORS preflight, meaning its origin must be checked
 * @param {Request} request
 */
function can_skip_preflight(request) {
	const content_type = request.headers.get('content-type');

	return (
		!content_type ||
		is_form_content_type(request) ||
		// sent by hyperlink auditing (`<a ping>`)
		matches_content_type(content_type, 'text/ping')
	);
}

/**
 * The origin SvelteKit treats as "self" when validating the `Origin` header on
 * cross-site requests.
 *
 * By default (`paths.origin` is `undefined`), SvelteKit derives the origin
 * from `request.url` (which is set by the adapter, and ultimately by the
 * platform). When `paths.origin` is configured — for example so that a preview
 * deployment whose URL isn't known at build time, or an app behind a reverse
 * proxy, can declare a canonical origin — that value takes precedence.
 *
 * @param {string | undefined} paths_origin the configured `kit.paths.origin`
 * @param {string} url_origin the origin derived from `request.url`
 * @returns {string}
 */
export function get_self_origin(paths_origin, url_origin) {
	return paths_origin || url_origin;
}

/**
 * Determines whether a request is cross-site.
 *
 * Modern browsers send the `Sec-Fetch-Site` Fetch Metadata header on every
 * request. It is set by the browser and cannot be influenced by page scripts,
 * so when present it takes precedence over the `Origin` header — which can be
 * absent, or opaque (`null`) for requests from e.g. sandboxed iframes or
 * `data:` URLs. `same-site` is treated as cross-site, matching the
 * exact-origin comparison: sibling subdomains are not trusted by default.
 *
 * Older browsers and non-browser clients don't send Fetch Metadata headers,
 * so for those we fall back to comparing the `Origin` header with the
 * self-origin.
 *
 * @param {Request} request
 * @param {string | null} request_origin
 * @param {string} self_origin
 * @returns {boolean}
 */
function is_cross_site(request, request_origin, self_origin) {
	const fetch_site = request.headers.get('sec-fetch-site');

	if (fetch_site !== null) {
		return fetch_site !== 'same-origin';
	}

	return request_origin !== self_origin;
}

/**
 * Determines whether a non-remote request should be rejected as a cross-site
 * request forgery (CSRF). Used by `respond.js` to gate form `POST`/`PUT`/
 * `PATCH`/`DELETE` requests whose `Origin` header doesn't match the app's
 * self-origin (and isn't in `trusted_origins`).
 *
 * When the browser sends Fetch Metadata headers, a request is additionally
 * rejected if it is cross-site and could have been sent without a CORS
 * preflight — either because of its content type, or because it is a
 * navigation or `no-cors` request, which are never preflighted whatever
 * their content type.
 *
 * @param {{
 *   request: Request;
 *   request_origin: string | null;
 *   self_origin: string;
 *   trusted_origins: string[];
 * }} input
 * @returns {boolean}
 */
export function is_csrf_forbidden({ request, request_origin, self_origin, trusted_origins }) {
	if (!mutating_form_methods.has(request.method)) {
		return false;
	}

	// trusted origins (payment providers, OAuth `form_post` callbacks, ...)
	// may make cross-origin form submissions
	if (request_origin !== null && trusted_origins.includes(request_origin)) {
		return false;
	}

	if (request.headers.get('sec-fetch-site') !== null) {
		if (!is_cross_site(request, request_origin, self_origin)) {
			return false;
		}

		// a cross-site request is forbidden if a browser could have sent it
		// without a CORS preflight — either because of its content type (this
		// also catches simple `cors`-mode requests, e.g. a cross-site `fetch`
		// with a `text/plain` body), or because of its mode (navigations and
		// `no-cors` requests are never preflighted, whatever their content type)
		return (
			can_skip_preflight(request) ||
			unpreflighted_fetch_modes.has(request.headers.get('sec-fetch-mode') ?? '')
		);
	}

	// older browsers and non-browser clients don't send Fetch Metadata — fall
	// back to checking the `Origin` header of requests whose content type a
	// browser could send cross-site without a CORS preflight
	return can_skip_preflight(request) && request_origin !== self_origin;
}

/**
 * Determines whether a remote-function request should be rejected as cross-site.
 *
 * Unlike form submissions, remote functions accept any content type (e.g.
 * `application/json`), so the check is solely on the request method and
 * whether the request is cross-site (per Fetch Metadata when available, else
 * the `Origin` header): a non-`GET` request is forbidden when it doesn't
 * originate from the app's self-origin. Unlike `is_csrf_forbidden`, entries
 * in `trusted_origins` are *not* honoured — remote function endpoints are an
 * implementation detail, not a public API, so cross-origin calls are
 * forbidden regardless.
 *
 * @param {{
 *   request: Request;
 *   request_origin: string | null;
 *   self_origin: string;
 * }} input
 * @returns {boolean}
 */
export function is_remote_forbidden({ request, request_origin, self_origin }) {
	return request.method !== 'GET' && is_cross_site(request, request_origin, self_origin);
}
