import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';

// Mirrors the get/set/delete contract the app already speaks (originally
// window.storage, then a localStorage shim). Backing it with Vercel KV means
// every device/browser hitting this deployment reads and writes the same
// record — that's what actually gives you multi-device sync, which
// localStorage (being per-browser) never could.
//
// Setup (one-time, in the Vercel dashboard):
//   1. Project → Storage → Create Database → KV (Upstash-backed Redis)
//   2. Connect it to this project — Vercel auto-injects the KV_* env vars
//   3. Redeploy
// No code changes needed after that; env vars are picked up automatically.

export async function GET(req: NextRequest) {
  const key = req.nextUrl.searchParams.get('key');
  if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400 });
  try {
    const value = await kv.get<string>(key);
    if (value === null || value === undefined) {
      return NextResponse.json(null, { status: 404 });
    }
    return NextResponse.json({ key, value, shared: true });
  } catch (e) {
    console.error('storage GET failed', e);
    return NextResponse.json({ error: 'storage read failed' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 });
  }
  const { key, value } = body || {};
  if (!key || typeof value !== 'string') {
    return NextResponse.json({ error: 'key and string value are required' }, { status: 400 });
  }
  try {
    await kv.set(key, value);
    return NextResponse.json({ key, value, shared: true });
  } catch (e) {
    console.error('storage POST failed', e);
    return NextResponse.json({ error: 'storage write failed' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const key = req.nextUrl.searchParams.get('key');
  if (!key) return NextResponse.json({ error: 'key is required' }, { status: 400 });
  try {
    await kv.del(key);
    return NextResponse.json({ key, deleted: true, shared: true });
  } catch (e) {
    console.error('storage DELETE failed', e);
    return NextResponse.json({ error: 'storage delete failed' }, { status: 500 });
  }
}
