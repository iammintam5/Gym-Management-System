import { NextRequest } from 'next/server';
import {
  CAMERA_MEASURE_HEADER,
  type CAMERA_STATION_V2_RULES,
} from '@gym/contracts';

const CAMERA_GRANT_HEADER =
  'x-camera-grant' satisfies (typeof CAMERA_STATION_V2_RULES)['grantHeaderName'];
const MAX_CAMERA_GRANT_LENGTH =
  128 satisfies (typeof CAMERA_STATION_V2_RULES)['maxGrantTokenLength'];

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ path: string[] }> };

async function forward(
  request: NextRequest,
  context: RouteContext,
): Promise<Response> {
  const { path } = await context.params;
  if (path.some((part) => !/^[a-zA-Z0-9_-]+$/.test(part)))
    return new Response('Invalid API path', { status: 400 });
  const configured =
    process.env.API_INTERNAL_URL ??
    process.env.NEXT_PUBLIC_API_URL ??
    'http://127.0.0.1:4000/api';
  const base = new URL(configured);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.pathname.startsWith('/api/gym')
  )
    return new Response('Invalid API configuration', { status: 503 });
  const target = new URL(
    `${base.href.replace(/\/$/, '')}/${path.map(encodeURIComponent).join('/')}`,
  );
  target.search = request.nextUrl.search;
  const headers = new Headers();
  for (const name of ['authorization', 'content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (request.headers.get(CAMERA_MEASURE_HEADER) === '1')
    headers.set(CAMERA_MEASURE_HEADER, '1');
  const rawCameraGrant = request.headers.get(CAMERA_GRANT_HEADER);
  if (rawCameraGrant !== null) {
    const trimmedGrant = rawCameraGrant.trim();
    if (
      trimmedGrant.length === 0 ||
      trimmedGrant.length > MAX_CAMERA_GRANT_LENGTH ||
      !/^[A-Za-z0-9_-]+$/.test(trimmedGrant)
    ) {
      return Response.json(
        {
          statusCode: 400,
          code: 'CAMERA_GRANT_INVALID',
          message: 'Invalid camera grant header',
        },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    headers.set(CAMERA_GRANT_HEADER, trimmedGrant);
  }
  const body = ['GET', 'HEAD'].includes(request.method)
    ? undefined
    : await request.arrayBuffer();
  if (body && body.byteLength > 2 * 1024 * 1024)
    return new Response('Request too large', { status: 413 });
  // Leave headroom for the booking API's bounded 10s pool wait + 30s transaction.
  // Other routes retain their existing deadline.
  const upstreamTimeoutMs =
    path[0] === 'class-bookings' && request.method === 'POST' ? 45_000 : 30_000;
  try {
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(upstreamTimeoutMs),
    });
    const payload = await upstream.arrayBuffer();
    const responseHeaders = new Headers({ 'Cache-Control': 'no-store' });
    const contentType = upstream.headers.get('content-type');
    if (contentType) responseHeaders.set('content-type', contentType);
    return new Response(payload, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch {
    return Response.json(
      { message: 'Không thể kết nối máy chủ. Vui lòng thử lại.' },
      { status: 502 },
    );
  }
}

export {
  forward as GET,
  forward as POST,
  forward as PATCH,
  forward as PUT,
  forward as DELETE,
  forward as HEAD,
};
