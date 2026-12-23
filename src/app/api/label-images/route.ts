import { NextResponse } from 'next/server';
import { generateObject } from 'ai';
import { z } from 'zod';
import { getVisionModel } from '@/lib/ai/provider';
import { checkRateLimit } from '@/lib/server/rateLimit';

export const runtime = 'nodejs';

const RequestSchema = z.object({
  images: z
    .array(
      z.object({
        id: z.string(),
        filename: z.string().max(200),
        dataUrl: z.string().startsWith('data:image/').max(1_500_000),
      })
    )
    .min(1)
    .max(25),
});

export async function POST(req: Request) {
  const rl = checkRateLimit(req, 'label-images', 10, 60_000);
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'Rate limit exceeded. Please wait before labeling more images.' },
      { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) } }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = RequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Vision auto-labeling accepts 1 to 25 resized image thumbnails.' },
      { status: 400 }
    );
  }

  const model = getVisionModel();
  if (!model) {
    return NextResponse.json(
      {
        error:
          'Vision AI Auto-Label requires GOOGLE_GENERATIVE_AI_API_KEY in .env.local. Deterministic subfolder and filename-regex labeling work with zero API keys!',
      },
      { status: 400 }
    );
  }

  try {
    const results: Array<{ id: string; label: string }> = [];

    for (const img of parsed.data.images) {
      const base64 = img.dataUrl.split(',')[1];
      const mimeMatch = img.dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
      const mimeType = mimeMatch?.[1] ?? 'image/jpeg';

      const out = await generateObject({
        model,
        schema: z.object({
          label: z.string().describe('Concise 1-2 word lowercase ML classification label, e.g. cat, laptop, sneaker'),
        }),
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Classify the primary subject of this image into a concise 1-2 word lowercase ML dataset label (no punctuation).',
              },
              {
                type: 'image',
                image: Buffer.from(base64, 'base64'),
                mimeType,
              },
            ],
          },
        ],
      });

      results.push({
        id: img.id,
        label: out.object.label
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '') || 'unlabeled',
      });
    }

    return NextResponse.json({ labels: results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Vision auto-label error.';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
