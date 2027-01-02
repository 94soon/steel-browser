import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { safeEqual, type Principal } from "../auth.js";
import { SqliteUsedTokens, type UsedTokens } from "./used-tokens.js";

const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
/** A client whose connection dropped may send the same refresh token again within this time. */
const REFRESH_GRACE_MS = 60_000;

/** The sign-in may only return to these places, whatever a client registers. */
const HOSTED_CALLBACKS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

interface Client {
  name: string;
  redirectUris: string[];
}

export interface AuthorizationRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  state?: string;
}

type TokenKind = "client" | "access" | "refresh";
interface TokenClaims {
  id: string;
  ownerId: string;
  clientId: string;
  resource: string;
  expiresAt: number;
}

const registrationSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.string().max(100).optional(),
});

function parseUrl(value: string): URL | undefined {
  return URL.canParse(value) ? new URL(value) : undefined;
}

function isLoopback(url: URL | undefined): url is URL {
  return url?.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname) && !url.username;
}

function isAllowedCallback(value: string): boolean {
  return HOSTED_CALLBACKS.includes(value) || isLoopback(parseUrl(value));
}

/** Programs on the user's computer listen on a new port each time, so the port may differ. */
function sameCallback(registered: string, given: string): boolean {
  if (registered === given) return true;
  const [a, b] = [parseUrl(registered), parseUrl(given)];
  return (
    isLoopback(a) &&
    isLoopback(b) &&
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search
  );
}

/**
 * The smallest OAuth server that Claude can sign in to: authorization code with PKCE.
 *
 * Tokens and client registrations are signed instead of stored, so they survive a restart. Only
 * the IDs of used refresh tokens are stored. Changing the secret (the API key) signs every client
 * out. Who approves a sign-in is decided by the caller of `approve`, which is where Google sign-in
 * would go.
 */
export class OAuthServer {
  private readonly signingKey: Buffer;
  private readonly codes = new Map<
    string,
    AuthorizationRequest & { ownerId: string; expiresAt: number }
  >();

  constructor(
    secret: string,
    private readonly now: () => number = Date.now,
    private readonly usedTokens: UsedTokens = new SqliteUsedTokens(),
  ) {
    this.signingKey = createHmac("sha256", secret).update("steel-manager oauth v1").digest();
  }

  metadata(origin: string) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  register(body: unknown) {
    const parsed = registrationSchema.safeParse(body);
    if (!parsed.success) {
      throw new OAuthError("invalid_client_metadata", "redirect_uris is missing or invalid.");
    }
    const { redirect_uris: redirectUris, client_name: name = "MCP client" } = parsed.data;
    if (!redirectUris.every(isAllowedCallback)) {
      throw new OAuthError(
        "invalid_redirect_uri",
        "Only Claude's callback address and addresses on the user's own computer are allowed.",
      );
    }
    return {
      client_id: this.sign("client", { name, redirectUris } satisfies Client),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  /** Checks the query of the approval page. Errors here must not redirect anywhere. */
  parseAuthorization(
    query: Record<string, string | undefined>,
    resource: string,
  ): AuthorizationRequest {
    const { client_id: clientId = "", redirect_uri: redirectUri = "", state } = query;
    const client = this.client(clientId);
    const known = client?.redirectUris.some((uri) => sameCallback(uri, redirectUri));
    if (!client || !known) {
      throw new OAuthError("invalid_client", "This app or its return address is not known here.");
    }
    if (query.response_type !== "code") {
      throw new OAuthError("unsupported_response_type", "Only response_type=code is supported.");
    }
    if (query.code_challenge_method !== "S256" || !query.code_challenge) {
      throw new OAuthError("invalid_request", "PKCE with S256 is required.");
    }
    this.checkResource(query.resource, resource);
    return {
      clientId,
      clientName: client.name,
      redirectUri,
      challenge: query.code_challenge,
      resource,
      state,
    };
  }

  /** Call only once the person has proved who they are. Returns where to send them. */
  approve(request: AuthorizationRequest, principal: Principal, issuer: string): string {
    this.forgetExpired();
    const code = randomBytes(32).toString("base64url");
    this.codes.set(code, {
      ...request,
      ownerId: principal.ownerId,
      expiresAt: this.now() + CODE_TTL_MS,
    });
    return this.callback(request, issuer, { code });
  }

  deny(request: AuthorizationRequest, issuer: string): string {
    return this.callback(request, issuer, { error: "access_denied" });
  }

  token(form: Record<string, string | undefined>, resource: string) {
    this.checkResource(form.resource, resource);
    if (form.grant_type === "authorization_code") return this.redeemCode(form, resource);
    if (form.grant_type === "refresh_token") return this.refresh(form, resource);
    throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  /** Who an access token belongs to, or null when it isn't valid at this address. */
  verify(token: string, resource: string): Principal | null {
    const claims = this.open<TokenClaims>("access", token);
    if (!claims || claims.expiresAt <= this.now() || claims.resource !== resource) return null;
    return { ownerId: claims.ownerId, app: this.client(claims.clientId)?.name };
  }

  private redeemCode(form: Record<string, string | undefined>, resource: string) {
    const grant = this.codes.get(form.code ?? "");
    this.codes.delete(form.code ?? "");
    const challenge = createHash("sha256")
      .update(form.code_verifier ?? "")
      .digest("base64url");
    if (
      !grant ||
      grant.expiresAt <= this.now() ||
      grant.clientId !== form.client_id ||
      grant.redirectUri !== form.redirect_uri ||
      grant.resource !== resource ||
      !safeEqual(grant.challenge, challenge)
    ) {
      throw new OAuthError("invalid_grant", "The code is not valid. Sign in again.");
    }
    return this.issue(grant.ownerId, grant.clientId, resource);
  }

  private refresh(form: Record<string, string | undefined>, resource: string) {
    this.forgetExpired();
    const claims = this.open<TokenClaims>("refresh", form.refresh_token ?? "");
    const usedAt = claims && this.usedTokens.usedAt(claims.id);
    if (
      !claims ||
      claims.expiresAt <= this.now() ||
      claims.clientId !== form.client_id ||
      claims.resource !== resource ||
      (usedAt != null && this.now() - usedAt > REFRESH_GRACE_MS)
    ) {
      throw new OAuthError("invalid_grant", "The refresh token is not valid. Sign in again.");
    }
    if (usedAt == null) this.usedTokens.add(claims.id, this.now(), claims.expiresAt);
    return this.issue(claims.ownerId, claims.clientId, resource);
  }

  private issue(ownerId: string, clientId: string, resource: string) {
    const token = (kind: TokenKind, ttl: number) =>
      this.sign(kind, {
        id: randomUUID(),
        ownerId,
        clientId,
        resource,
        expiresAt: this.now() + ttl,
      } satisfies TokenClaims);
    return {
      access_token: token("access", ACCESS_TTL_MS),
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: token("refresh", REFRESH_TTL_MS),
    };
  }

  private client(clientId: string): Client | null {
    // Claude can also name itself with the address of a public document. Its callbacks are
    // fixed above, so there is no need to fetch an address that a stranger could choose.
    const url = parseUrl(clientId);
    if (url?.protocol === "https:" && ["claude.ai", "claude.com"].includes(url.host)) {
      return {
        name: "Claude",
        redirectUris: [
          ...HOSTED_CALLBACKS,
          "http://localhost/callback",
          "http://127.0.0.1/callback",
        ],
      };
    }
    return this.open<Client>("client", clientId);
  }

  private callback(
    { redirectUri, state }: AuthorizationRequest,
    issuer: string,
    params: Record<string, string>,
  ): string {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...params, state, iss: issuer })) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    return url.href;
  }

  private checkResource(given: string | undefined, expected: string): void {
    if (given !== undefined && given.replace(/\/$/, "") !== expected) {
      throw new OAuthError("invalid_target", `This server only signs in to ${expected}.`);
    }
  }

  private mac(kind: TokenKind, payload: string): string {
    return createHmac("sha256", this.signingKey).update(`${kind}.${payload}`).digest("base64url");
  }

  private sign(kind: TokenKind, value: object): string {
    const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${payload}.${this.mac(kind, payload)}`;
  }

  private open<T>(kind: TokenKind, token: string): T | null {
    const [payload = "", mac = "", ...rest] = token.split(".");
    if (rest.length > 0 || !safeEqual(this.mac(kind, payload), mac)) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString()) as T;
  }

  private forgetExpired(): void {
    for (const [code, { expiresAt }] of this.codes) {
      if (expiresAt <= this.now()) this.codes.delete(code);
    }
    this.usedTokens.forgetExpired(this.now());
  }
}
