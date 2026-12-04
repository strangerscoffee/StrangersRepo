/** A mail recipient's browser receives the proof. HTTP requests for the sign-in page omit the fragment. */
export function wholesaleAccountLink(signinUrl: string, kind: "invite" | "reset", token: string): string {
  const link = new URL(signinUrl);
  link.hash = new URLSearchParams({ [kind]: token }).toString();
  return link.href;
}

/** Older, already-open sign-in pages can still validate the same proof using the original query format. */
export function wholesaleLinkToken(req: Request): string | null {
  const authorization = req.headers.get("authorization");
  if (authorization === null) return new URL(req.url).searchParams.get("token");
  return /^Bearer ([a-f0-9]{16,128})$/i.exec(authorization)?.[1] ?? null;
}
