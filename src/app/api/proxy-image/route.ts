import { NextResponse } from 'next/server';
import { safeFetch } from '@/lib/scraper/ssrfGuard';

export const runtime = 'nodejs';

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const targetUrl = searchParams.get('url')?.trim();

  if (!targetUrl) {
    return NextResponse.json({ error: 'Missing url parameter.' }, { status: 400 });
  }

  try {
    const res = await safeFetch(targetUrl, {
      timeoutMs: 10000,
      maxBytes: 5 * 1024 * 1024,
      accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5',
    });

    if (res.status < 200 || res.status >= 300) {
      return NextResponse.json({ error: `Image host returned HTTP ${res.status}` }, { status: 502 });
    }

    const ct = res.contentType.toLowerCase();
    if (!ct.startsWith('image/')) {
      return NextResponse.json(
        { error: `Blocked non-image content-type: ${ct || 'unknown'}` },
        { status: 415 }
      );
    }

    return new NextResponse(Buffer.from(res.body), {
      status: 200,
      headers: {
        'Content-Type': res.contentType,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Proxy fetch failed.';
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
