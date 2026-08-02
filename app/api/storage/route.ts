import { NextRequest, NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';

// Mirrors the get/set/delete contract the app already speaks (originally
// window.storage, then a localStorage shim). Backing it with a real Redis
// database means every device/browser hitting this deployment reads and
// writes the same record — that's what actually gives you multi-device
// sync, which localStorage (being per-browser) never could.
//
// Setup (one-time, in the Vercel dashboard):
//   1. Project → Storage → Marketplace Database Providers → Upstash → Redis
//   2. Connect it to this project — Vercel auto-injects credentials as env vars
//   3. Redeploy
// The exact env var names vary slightly by how the integration was set up,
// so this checks both common naming schemes for robustness.
//
// This route must NEVER be cached — every read has to hit Redis fresh, or
// devices will see stale data even though writes are succeeding. Both lines
// below are needed: `dynamic` stops Next.js from statically evaluating the
// route at build time, and the no-store header stops the browser/CDN layer
// from caching the response independently of that.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

function noStoreHeaders() {
  return { 'Cache-Control': 'no-store, max-age=0, must-revalidate' };
}

function redisClient() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error('Redis credentials not found — connect an Upstash database to this project in the Vercel dashboard.');
  }
  // automaticDeserialization: false — the app already sends/expects a plain
  // JSON string (it does its own JSON.stringify/parse). Without this flag,
  // Upstash silently auto-parses that string back into an object on every
  // read, which broke the app's own JSON.parse downstream and made every
  // page load quietly fail and fall back to demo data.
  return new Redis({ url, token, automaticDeserialization: false });
}

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get('key');
  if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400, headers: noStoreHeaders() });
  try {
    const redis = redisClient();
    const value = await redis.get<string>(key);
    if (value === null || value === undefined) {
      return NextResponse.json(null, { status: 404, headers: noStoreHeaders() });
    }
    return NextResponse.json({ key, value, shared: true }, { headers: noStoreHeaders() });
  } catch (e) {
    console.error('storage GET failed', e);
    return NextResponse.json({ error: 'storage read failed' }, { status: 500, headers: noStoreHeaders() });
  }
}

export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400, headers: noStoreHeaders() });
  }
  const { key, value } = body || {};
  if (!key || typeof value !== 'string') {
    return NextResponse.json({ error: 'key and string value are required' }, { status: 400, headers: noStoreHeaders() });
  }
  try {
    const redis = redisClient();
    await redis.set(key, value);
    return NextResponse.json({ key, value, shared: true }, { headers: noStoreHeaders() });
  } catch (e) {
    console.error('storage POST failed', e);
    return NextResponse.json({ error: 'storage write failed' }, { status: 500, headers: noStoreHeaders() });
  }
}

export async function DELETE(req: NextRequest) {
  const key = req.nextUrl.searchParams.get('key');
  if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400, headers: noStoreHeaders() });
  try {
    const redis = redisClient();
    await redis.del(key);
    return NextResponse.json({ key, deleted: true, shared: true }, { headers: noStoreHeaders() });
  } catch (e) {
    console.error('storage DELETE failed', e);
    return NextResponse.json({ error: 'storage delete failed' }, { status: 500, headers: noStoreHeaders() });
  }
}
