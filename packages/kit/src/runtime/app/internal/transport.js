/** @import { Transport } from '@sveltejs/kit/hooks' */
/** @import { UnevalReplacer } from 'devalue' */
import * as devalue from 'devalue';
import { BROWSER, DEV } from 'esm-env';

/**
 * Context describing the remote call (or live stream connection/message) that a
 * transport payload belongs to. It is passed as the second argument to custom
 * transporter `decode` functions so that stateful decoders can attribute each
 * value to the call that produced it when several remote calls are in flight
 * concurrently and their responses arrive out of order.
 *
 * `call_id` is always present; the remaining fields are best-effort and may be
 * omitted depending on the parsing entry point.
 *
 * @typedef {Object} DecodeCallContext
 * @property {string} call_id - Unique id for this call/stream connection
 * @property {string} [id] - Alias of `call_id` (the id that distinguishes this call)
 * @property {string} [callId] - Camel-case alias of `call_id`
 * @property {string} [kind] - The kind of remote call: `'query' | 'command' | 'batch' | 'form' | 'live' | 'prerender'`
 * @property {string} [remote_id] - The remote function id (e.g. `'hash/query'`)
 * @property {string} [remoteId] - Camel-case alias of `remote_id`
 * @property {string} [payload] - The encoded payload/argument key identifying a query instance
 * @property {string[]} [payloads] - Payload keys carried by a batch call
 * @property {string} [url] - The request URL
 * @property {string} [method] - The HTTP method used for the call
 */

/** @type {(thing: any) => string} */
export let uneval = () => {
	throw new Error(DEV ? 'called uneval before init_transport' : '');
};

/** @type {(data: any) => string} */
export let stringify = () => {
	throw new Error(DEV ? 'called stringify before init_transport' : '');
};

/** @type {(data: string, context?: DecodeCallContext) => any} */
export let parse = (_data, _context) => {
	throw new Error(DEV ? 'called parse before init_transport' : '');
};

/** @type {Record<string, (data: any) => any>} */
export let encoders = {};

/** @type {Record<string, (data: any) => any>} */
export let decoders = {};

export let has_custom_transporters = false;

/**
 * Whether we're running with `devalue` 5, which passes `uneval` replacers a nested
 * `uneval` and expects a string back, rather than the `js` tag `devalue` 6 passes.
 *
 * A server build can load the app's copy of `devalue` instead of ours, and
 * that copy is `devalue` 5 when the app has a version of Svelte older than 5.59.2.
 *
 * TODO remove once https://github.com/vitejs/vite/issues/24218 is fixed
 */
export let is_devalue_5 = false;

/**
 * Monotonic counter used to give each decode context a unique `call_id` within
 * the current realm. Contexts are created per call/connection — never stored
 * in a shared "current call" variable — so concurrent decodes cannot overwrite
 * each other's attribution.
 */
let decode_call_sequence = 0;

/**
 * Create the call context attached to a transport decode operation.
 *
 * @param {Omit<DecodeCallContext, 'call_id' | 'callId'> & { call_id?: string }} [context]
 * @returns {DecodeCallContext}
 */
export function create_decode_call_context(context = {}) {
	const call_id = context.call_id ?? `sveltekit-decode-${++decode_call_sequence}`;

	return {
		...context,
		call_id,
		id: call_id,
		callId: call_id,
		...(context.remote_id === undefined ? {} : { remoteId: context.remote_id })
	};
}

/**
 * Context-aware variant of {@link parse}: decodes a devalue payload and passes
 * `context` as the second argument to every custom transporter decoder.
 *
 * Equivalent to `parse(data, context)`; the one-argument `parse(data)` usage is
 * unchanged and decodes without a call context.
 *
 * @param {string} data
 * @param {DecodeCallContext} [context]
 * @returns {any}
 */
export function parse_with_context(data, context) {
	return parse(data, context);
}

/**
 * Wrap a map of transporter decoders so that every custom decoder is invoked
 * with the given call context as its second argument:
 *
 * ```js
 * decode(encodedValue, context)
 * ```
 *
 * Decoders that only declare a single parameter (the original usage) simply
 * ignore the extra argument and keep working unchanged. When no context is
 * supplied the original decoder map is returned untouched, so the original
 * single-argument decoding path is preserved exactly.
 *
 * @param {Record<string, (data: any, context?: DecodeCallContext) => any>} revivers
 * @param {DecodeCallContext | undefined} [context]
 * @returns {Record<string, (data: any) => any>}
 */
export function bind_decode_context(revivers, context) {
	if (!context) {
		return /** @type {Record<string, (data: any) => any>} */ (revivers);
	}

	/** @type {Record<string, (data: any) => any>} */
	const bound = {};

	for (const type of Object.keys(revivers)) {
		const decode = revivers[type];
		bound[type] = (data) => decode(data, context);
	}

	return bound;
}

/**
 * Turns a value with a custom transporter into an `app.decode(...)` call
 * @type {UnevalReplacer}
 */
export let replacer = (thing, js) => {
	for (const key of Object.keys(encoders)) {
		const encoded = encoders[key](thing);
		if (encoded) {
			return js`app.decode(${key}, ${encoded})`;
		}
	}
};

/**
 * The `devalue` 5 equivalent of `replacer`
 * @param {unknown} thing
 * @param {(value: any) => string} uneval
 */
function devalue_5_replacer(thing, uneval) {
	for (const key of Object.keys(encoders)) {
		const encoded = encoders[key](thing);
		if (encoded) {
			return `app.decode(${uneval(key)}, ${uneval(encoded)})`;
		}
	}
}

/**
 *
 * @param {Transport} transport
 */
export function init_transport(transport) {
	const transporters = Object.entries(transport);

	has_custom_transporters = transporters.length > 0;

	encoders = Object.fromEntries(transporters.map(([k, v]) => [k, v.encode]));
	decoders = Object.fromEntries(transporters.map(([k, v]) => [k, v.decode]));

	if (!BROWSER) {
		devalue.uneval({}, (_, js) => {
			try {
				// the `js` tag throws unless it's used as a tagged template
				is_devalue_5 = typeof (/** @type {any} */ (js)(0)) === 'string';
			} catch {
				is_devalue_5 = false;
			}
		});

		if (is_devalue_5) {
			replacer = /** @type {any} */ (devalue_5_replacer);
		}
	}

	uneval = (data) => devalue.uneval(data, replacer);
	stringify = (data) => devalue.stringify(data, encoders);
	parse = (data, context) => devalue.parse(data, bind_decode_context(decoders, context));
}
