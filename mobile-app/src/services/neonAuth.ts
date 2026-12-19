import { createAuthClient } from '@neon/auth';
import { BetterAuthReactAdapter } from '@neon/auth/react/adapters';

const authUrl = (import.meta.env.VITE_NEON_AUTH_URL as string | undefined)?.trim();

export const neonAuthConfigured = Boolean(authUrl);
export const authClient = authUrl
  ? createAuthClient(authUrl, { adapter: BetterAuthReactAdapter() })
  : null;

export async function getNeonAccessToken(): Promise<string | null> {
  if (!authClient) return null;
  const { data, error } = await authClient.token();
  if (error) throw error;
  return data?.token ?? null;
}

export async function getNeonAuthHeaders(): Promise<Record<string, string>> {
  const token = await getNeonAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
