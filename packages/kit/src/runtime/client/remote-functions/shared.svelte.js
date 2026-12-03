/** @import { RemoteFunctionResponse, RemoteFunctionData, RemoteFunctionDataNode } from 'types' */
/** @import { RemoteQueryUpdate } from '$app/server' */
/** @import { CacheEntry } from './cache.svelte.js' */
/** @import { DecodeCallContext } from '#app/internal/transport' */
import * as devalue from 'devalue';
import { DEV } from 'esm-env';
import { app, _goto, live_query_map, query_map, query_responses } from '../client.js';
import { dev_fetch } from '../fetcher.js';
import { HttpError, Redirect, HandledHttpError } from '@sveltejs/kit/internal';
import { untrack } from 'svelte';
import { create_remote_key, split_remote_key } from '../../shared.js';
import { navigating, page, notify_version } from '#app/state/client';
import { bind_decode_context, create_decode_call_context } from '#app/internal/transport';
import * as e from '../../../messages/client-errors.js';

/** Indicates a query function, as opposed to a query instance */
export const QUERY_FUNCTION_ID = Symbol('sveltekit.query_function_id');
/** Indicates a query override callback, used to release the override */
export const QUERY_OVERRIDE_KEY = Symbol('sveltekit.query_override_key');
/** Indicates a query instance */
export const QUERY_RESOURCE_KEY = Symbol('sveltekit.query_resource_key');

/**
 * If we're inside a reactive context, pin a cache entry for as long as the
 * surrounding effect is alive. Without this, a transiently-referenced
 * `QueryProxy`/`LiveQueryProxy` (e.g. one produced by `{await fn()}` in a
 * template or by `$derived(await fn())`) would be eligible for GC as soon as
 * the awaited value has been read, after which the FinalizationRegistry
 * would evict the cache entry — even though the consuming effect is still
 * alive and may rely on the entry being refreshed (e.g. via `refreshAll()`
 * or a server-initiated single-flight refresh).
 *
 * @template TResource
 * @param {Map<string, Map<string, { resource: TResource }>>} cache_map
 * @param {{ manual_ref: (entry: any, id: string, payload: string) => () => void }} cache
 * @param {string} id
 * @param {string} payload
 */
export function pin_in_effect(cache_map, cache, id, payload) {
	try {
		$effect.pre(() => {
			const entry = cache_map.get(id)?.get(payload);
			if (!entry) return;
			return cache.manual_ref(entry, id, payload);
		});
	} catch {
		// not in an effect context — nothing to pin
	}
}

/**
 * Wrap a proxy's `then`/`catch`/`finally` function so that the underlying
 * cache entry stays pinned for the lifetime of the awaited promise. Without
 * this, a proxy awaited outside any effect (e.g. in an event handler) could
 * be GC'd between the `.then` getter returning the thenable and the
 * underlying promise settling, causing the FinalizationRegistry to evict the
 * cache entry mid-flight and the awaited value to resolve to Svelte's
 * `UNINITIALIZED` sentinel from a torn-down `$derived`.
 *
 * @template TResource
 * @template {(...args: any[]) => Promise<any>} TThen
 * @param {Map<string, Map<string, { resource: TResource }>>} cache_map
 * @param {{ manual_ref: (entry: any, id: string, payload: string) => () => void }} cache
 * @param {string} id
 * @param {string} payload
 * @param {TThen} then
 * @returns {TThen}
 */
export function pin_while_resolving(cache_map, cache, id, payload, then) {
	return /** @type {TThen} */ (
		(...a) => {
			const entry = cache_map.get(id)?.get(payload);
			const release = entry ? cache.manual_ref(entry, id, payload) : undefined;
			const promise = then(...a);
			if (release) {
				promise.then(release, release);
			}
			return promise;
		}
	);
}

/**
 * @returns {{ 'x-sveltekit-pathname': string, 'x-sveltekit-search': string }}
 */
/**
 * Unwraps a `RemoteFunctionDataNode` that was serialized during SSR,
 * rethrowing serialized errors so the consuming resource ends up
 * in the same failed state it had on the server
 * @param {RemoteFunctionDataNode} node
 */
export function unwrap_node(node) {
	if (node.e) {
		throw new HandledHttpError(node.e);
	}

	return node.v;
}

export function get_remote_request_headers() {
	// This will be the correct value of the current or soon-current url,
	// even in forks because it's state-based - therefore not using window.location.
	// Use untrack(...) to Avoid accidental reactive dependency on pathname/search
	return untrack(() => {
		const url = navigating?.to?.url ?? page.url;

		return {
			'x-sveltekit-pathname': url.pathname,
			'x-sveltekit-search': url.search
		};
	});
}

/**
 * Best-effort extraction of the remote function id and payload from a remote
 * call URL. URLs in tests and embedders may be relative or otherwise unusual,
 * so this never throws.
 *
 * @param {string} url
 * @returns {{ remote_id?: string, payload?: string }}
 */
function parse_remote_call_url(url) {
	try {
		const parsed = new URL(
			url,
			typeof location !== 'undefined' ? location.href : 'http://localhost/'
		);
		const match = /\/remote\/([^?#]+)/.exec(parsed.pathname);

		if (!match) return {};

		// The path is `<hash>/<name>` for ordinary calls; `prerender` appends
		// the encoded payload as an additional trailing segment.
		const segments = decodeURIComponent(match[1]).split('/');
		const payload_param = parsed.searchParams.get('payload');

		if (payload_param) {
			return { remote_id: segments.slice(0, 2).join('/'), payload: payload_param };
		}

		if (segments.length > 2) {
			return { remote_id: segments.slice(0, 2).join('/'), payload: segments.slice(2).join('/') };
		}

		return { remote_id: segments.join('/') };
	} catch {
		return {};
	}
}

/**
 * Create the call context that is attached to every transport decode performed
 * for one `remote_request` call. A fresh context is created per request (and per
 * live connection / cached message), rather than stored in a shared variable,
 * so concurrent responses can never inherit each other's attribution.
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {Partial<DecodeCallContext>} [hint] - Call-site supplied details (kind, remote id, ...)
 * @returns {DecodeCallContext}
 */
export function create_remote_call_context(url, init, hint) {
	const method = init?.method ?? 'GET';
	const from_url = parse_remote_call_url(url);

	/** @type {Partial<DecodeCallContext>} */
	const details = {
		url,
		method,
		...from_url,
		...hint
	};

	// Every parse entry gets the same shape of attribution; call sites that know
	// their precise kind (command/batch/live/prerender/form) supply it via `hint`.
	if (!details.kind) {
		details.kind = method === 'POST' ? 'request' : 'query';
	}

	return create_decode_call_context(details);
}

/**
 * Decode a serialized remote-function payload with the app's transport
 * decoders, passing the owning call's context to each custom `decode`.
 *
 * The one-argument form (`decode_remote_data(data)`) still works: without a
 * context the raw decoder map is used exactly as `devalue.parse(data, app.decoders)`
 * did before context-aware decoding.
 *
 * @param {string} data
 * @param {DecodeCallContext} [context]
 * @returns {any}
 */
export function decode_remote_data(data, context) {
	return devalue.parse(data, bind_decode_context(app.decoders, context));
}

/**
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {Set<string> | null} [refreshes]
 * @param {Partial<DecodeCallContext>} [context_hint]
 */
export async function remote_request(url, init, refreshes, context_hint) {
	const call_context = create_remote_call_context(url, init, context_hint);

	const response = await (DEV ? dev_fetch : fetch)(url, init);
	const status = response.status;

	// detect new deployments from the response header
	notify_version(response.headers.get('x-sveltekit-version'));

	if (!response.ok) {
		const result = await response.json().catch(() => undefined);

		throw result?.type === 'error'
			? new HandledHttpError({ status, ...result.error })
			: new HttpError({ status, message: response.statusText });
	}

	const result = /** @type {RemoteFunctionResponse} */ (await response.json());

	if (result.type === 'error') {
		throw new HandledHttpError(result.error);
	}

	const data = /** @type {RemoteFunctionData} */ (
		result.data ? decode_remote_data(result.data, call_context) : {}
	);

	/**
	 * @param {string} key
	 * @param {CacheEntry | undefined} entry
	 * @param {any} result
	 */
	function refresh(key, entry, result) {
		if (entry?.resource) {
			if (result.e) {
				entry.resource.fail(new HandledHttpError(result.e));
			} else {
				entry.resource.set(result.v);
			}
		} else if (!result.e) {
			// `query_responses` stores `{ v }`/`{ e }` nodes, not raw values.
			// Errors are deliberately dropped here: they are responses to a specific
			// refresh, not durable state a future resource should initialize with
			query_responses[key] = result;
		}
	}

	// update queries with refreshed data
	if (data.q) {
		for (const key in data.q) {
			refreshes?.delete(key);
			const parts = split_remote_key(key);
			const entry = query_map.get(parts.id)?.get(parts.payload);

			refresh(key, entry, data.q[key]);
		}
	}

	// reconnect live queries
	if (data.l) {
		for (const key in data.l) {
			refreshes?.delete(key);
			const parts = split_remote_key(key);
			const entry = live_query_map.get(parts.id)?.get(parts.payload);

			refresh(key, entry, data.l[key]);

			// `fail()` is terminal, so only reconnect on the success path —
			// reconnecting after a hard failure would wipe the error state and
			// restart the stream (see commit 63a3e83 regression).
			if (!data.l[key].e) {
				void entry?.resource.reconnect();
			}
		}
	}

	for (const key of data.i ?? []) refreshes?.delete(key);

	return data;
}

/** @param {Set<string> | null} refreshes */
export function fail_unhandled_refreshes(refreshes) {
	for (const key of refreshes ?? []) {
		const parts = split_remote_key(key);
		const entry =
			query_map.get(parts.id)?.get(parts.payload) ??
			live_query_map.get(parts.id)?.get(parts.payload);
		entry?.resource.fail(
			new HttpError({
				status: 400,
				message: 'Requested update was not handled by the remote function'
			})
		);
	}
}

/**
 * @param {RemoteFunctionResponse} response
 * @returns {Promise<Extract<RemoteFunctionResponse, { type: 'result' }>>}
 */
export async function handle_side_channel_response(response) {
	if (response.type === 'redirect') {
		// Use internal version to allow redirects to external URLs
		await _goto(response.location);
		throw new Redirect(307, response.location);
	}

	if (response.type === 'error') {
		throw new HandledHttpError(response.error);
	}

	return response;
}

/**
 * Given an array of updates, which could be query instances, query functions, or query override release functions,
 * categorize them into overrides (which need to be released after the command completes), refreshes (which
 * just need to be refreshed after the command completes), or both.
 *
 * @param {RemoteQueryUpdate[]} updates
 * @returns {{ overrides: Array<() => void>, refreshes: Set<string> }}
 */
export function categorize_updates(updates) {
	/** @type {Set<string>} */
	const override_keys = new Set();
	/** @type {Array<() => void>} */
	const overrides = [];
	/** @type {Set<string>} */
	const refreshes = new Set();

	for (const update of updates) {
		if (typeof update === 'function') {
			if (Object.hasOwn(update, QUERY_FUNCTION_ID)) {
				// this is a query function (not instance), so we need to find all active instances
				// of this function and request that they be refreshed/reconnected by the command handler
				// @ts-expect-error
				const id = /** @type {string} */ (update[QUERY_FUNCTION_ID]);
				const entries = query_map.get(id) ?? live_query_map.get(id);

				if (entries) {
					for (const payload of entries.keys()) {
						refreshes.add(create_remote_key(id, payload));
					}
				}

				continue;
			}

			if (Object.hasOwn(update, QUERY_OVERRIDE_KEY)) {
				// this is a query override release function, so we need to both request that the query instance
				// be refreshed _and_ stash the release function so we can release the override after the command completes
				// @ts-expect-error
				const key = /** @type {string} */ (update[QUERY_OVERRIDE_KEY]);
				refreshes.add(key);

				if (override_keys.has(key)) {
					e.remote_updates_duplicate_override();
				}

				override_keys.add(key);
				overrides.push(/** @type {() => void} */ (update));
				continue;
			}

			// this is just a regular function provided by some user integration, so we can just stash it in the overrides array
			overrides.push(/** @type {() => void} */ (update));
			continue;
		}

		if (
			typeof update === 'object' &&
			update !== null &&
			Object.hasOwn(update, QUERY_RESOURCE_KEY)
		) {
			// this is a query instance, so we just need to request that it be refreshed
			// @ts-expect-error
			refreshes.add(/** @type {string} */ (update[QUERY_RESOURCE_KEY]));
			continue;
		}

		e.remote_updates_invalid_argument();
	}

	return { overrides, refreshes };
}
