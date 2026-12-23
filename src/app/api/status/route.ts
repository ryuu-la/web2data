import { NextResponse } from 'next/server';
import { getActiveAIProvider, getGeminiModelId } from '@/lib/ai/provider';

export const runtime = 'nodejs';

export async function GET() {
  const provider = getActiveAIProvider();
  const model =
    provider === 'gemini'
      ? getGeminiModelId()
      : provider === 'groq'
        ? 'llama-3.3-70b-versatile'
        : 'heuristic';
  return NextResponse.json({
    provider,
    model,
    visionEnabled: Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()),
  });
}
