import { forwardToApi } from '@/lib/api-proxy';

export const dynamic = 'force-dynamic';

// A more specific route (`/api/status`) wins over this catch-all.
export const GET = forwardToApi;
export const POST = forwardToApi;
export const PUT = forwardToApi;
export const PATCH = forwardToApi;
export const DELETE = forwardToApi;
export const HEAD = forwardToApi;
export const OPTIONS = forwardToApi;
