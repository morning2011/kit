/** @type {import('@sveltejs/kit').RequestHandler} */
export function GET() {
	return new Response('GET');
}

/** @type {import('@sveltejs/kit').RequestHandler} */
export function POST() {
	return new Response('POST');
}

/** @type {import('@sveltejs/kit').RequestHandler} */
export function PUT() {
	return new Response('PUT');
}

/** @type {import('@sveltejs/kit').RequestHandler} */
export function DELETE() {
	return new Response('DELETE');
}
