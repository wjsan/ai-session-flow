import { execFileSync } from "node:child_process";

let cachedToken: string | undefined;

/** GH_TOKEN, then GITHUB_TOKEN, then the token of the GitHub CLI login. */
export function githubToken(): string {
  if (cachedToken) return cachedToken;
  const fromEnv = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (fromEnv) return (cachedToken = fromEnv);
  try {
    const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (token) return (cachedToken = token);
  } catch {
    // fall through
  }
  throw new Error("No GitHub token. Set GH_TOKEN or log in with `gh auth login` (scopes: repo, project).");
}

export class GraphQLError extends Error {}

export async function graphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(process.env.GITHUB_GRAPHQL_URL ?? "https://api.github.com/graphql", {
    method: "POST",
    headers: {
      authorization: `bearer ${githubToken()}`,
      "content-type": "application/json",
      "user-agent": "ai-session-flow",
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[]; message?: string };
  if (!res.ok || body.errors?.length) {
    const msg = body.errors?.map((e) => e.message).join("; ") ?? body.message ?? `HTTP ${res.status}`;
    throw new GraphQLError(msg);
  }
  return body.data as T;
}
