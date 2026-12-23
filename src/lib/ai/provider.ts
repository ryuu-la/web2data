import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import type { LanguageModelV1 } from 'ai';
import type { AIProviderName } from '@/types/dataset';

export function getGeminiModelId(): string {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
}

export function getActiveAIProvider(): AIProviderName {
  if (process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) return 'gemini';
  if (process.env.GROQ_API_KEY?.trim()) return 'groq';
  return 'heuristic';
}

export function getRuleCompilerModel(): {
  model: LanguageModelV1 | null;
  provider: AIProviderName;
} {
  const googleKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (googleKey) {
    const google = createGoogleGenerativeAI({ apiKey: googleKey });
    return { model: google(getGeminiModelId()), provider: 'gemini' };
  }

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    const groq = createGroq({ apiKey: groqKey });
    return { model: groq('llama-3.3-70b-versatile'), provider: 'groq' };
  }

  return { model: null, provider: 'heuristic' };
}

export function getVisionModel(): LanguageModelV1 | null {
  const googleKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (!googleKey) return null;
  const google = createGoogleGenerativeAI({ apiKey: googleKey });
  return google(getGeminiModelId());
}
