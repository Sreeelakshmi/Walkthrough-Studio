import { getNeonAccessToken } from './neonAuth';

const functionUrl = (import.meta.env.VITE_NEON_FUNCTION_URL as string | undefined)?.replace(/\/+$/, '');

export interface NeonAiModel {
  id: string;
  name?: string;
  enabled?: boolean;
}

export async function listNeonAiModels(): Promise<NeonAiModel[]> {
  if (!functionUrl) throw new Error('Neon Functions URL is not configured.');
  const token = await getNeonAccessToken();
  if (!token) throw new Error('Sign in to check the Neon AI Gateway.');
  const response = await fetch(`${functionUrl}/ai/models`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Neon AI Gateway returned HTTP ${response.status}.`);
  const result = (await response.json()) as { data?: NeonAiModel[] };
  return result.data ?? [];
}

export async function askNeonAi(
  model: string,
  prompt: string,
): Promise<string> {
  if (!functionUrl) throw new Error('Neon Functions URL is not configured.');
  const token = await getNeonAccessToken();
  if (!token) throw new Error('Sign in to use the Neon AI Gateway.');
  const response = await fetch(`${functionUrl}/ai/chat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(result.error || `Neon AI Gateway returned HTTP ${response.status}.`);
  }
  const result = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return result.choices?.[0]?.message?.content ?? '';
}
