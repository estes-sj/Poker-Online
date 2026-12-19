import type { FastifyInstance } from "fastify";
import { AccessToken } from "livekit-server-sdk";
import { createHash } from "node:crypto";

import { prisma } from "../../../../packages/db/src/index.js";

import { getPublicErrorMessage } from "../../../../packages/db/src/public-error.js";

import type { AuthService } from "../services/auth-service.js";

interface TurnTlsOverride {
  domain: string;
  port: number;
  url: string;
}

export async function mediaRoutes(app: FastifyInstance, authService: AuthService): Promise<void> {
  app.post("/v1/media/token", async (request, reply) => {
    const sessionToken = getBearerToken(request.headers.authorization);

    if (!sessionToken) {
      return reply.code(401).send({ error: "Missing bearer token." });
    }

    const account = await authService.getAccountByToken(sessionToken);

    if (!account) {
      return reply.code(401).send({ error: "Invalid session token." });
    }

    const body = request.body as Partial<{ slug: string; participantName: string }>;
    const livekitApiKey = process.env.LIVEKIT_API_KEY?.trim();
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET?.trim();
    const livekitWsUrl = resolveLiveKitWsUrl(request.headers.host, request.headers["x-forwarded-host"], request.headers["x-forwarded-proto"], process.env.LIVEKIT_WS_URL?.trim());
    const turnTls = resolveTurnTlsOverride(process.env.LIVEKIT_TURN_DOMAIN, process.env.LIVEKIT_TURN_TLS_PORT);

    if (!livekitApiKey || !livekitApiSecret) {
      return reply.code(500).send({ error: "LiveKit is not configured for token issuance." });
    }

    try {
      const roomName = requireString(body.slug, "slug");

      if (!(await canJoinRoomMedia(roomName, account.id))) {
        return reply.code(403).send({ error: "Join the room with the correct password before entering." });
      }

      const participantName = optionalString(body.participantName) ?? account.displayName;
      const participantIdentity = buildMediaParticipantIdentity(account.id, sessionToken);
      const accessToken = new AccessToken(livekitApiKey, livekitApiSecret, {
        identity: participantIdentity,
        name: participantName,
        metadata: JSON.stringify({ accountId: account.id }),
      });

      accessToken.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
      });

      return reply.send({
        token: await accessToken.toJwt(),
        wsUrl: livekitWsUrl,
        roomName,
        turnTls,
        participant: {
          id: participantIdentity,
          accountId: account.id,
          name: participantName,
        },
      });
    } catch (error) {
      return reply.code(400).send({
        error: getPublicErrorMessage(error, "Unable to issue a media token."),
      });
    }
  });
}

/** A password-protected room only shares voice and video with accounts that entered its password. */
async function canJoinRoomMedia(slug: string, accountId: string): Promise<boolean> {
  const room = await prisma.room.findUnique({
    where: { slug },
    select: { adminId: true, passwordHash: true, runtimeState: true },
  });

  if (!room?.passwordHash || room.adminId === accountId) {
    return true;
  }

  const runtimeState = room.runtimeState as { joinedViewerAccountIds?: unknown; table?: { players?: Array<{ accountId?: unknown }> } } | null;
  const joinedAccountIds = Array.isArray(runtimeState?.joinedViewerAccountIds) ? runtimeState.joinedViewerAccountIds : [];

  return joinedAccountIds.includes(accountId)
    || (runtimeState?.table?.players ?? []).some((player) => player.accountId === accountId);
}

function buildMediaParticipantIdentity(accountId: string, sessionToken: string): string {
  const sessionFingerprint = createHash("sha256").update(sessionToken).digest("hex").slice(0, 12);
  return `${accountId}:${sessionFingerprint}`;
}

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Field '${fieldName}' is required.`);
  }

  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function getBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return null;
  }

  return authorizationHeader.slice("Bearer ".length).trim() || null;
}

function resolveLiveKitWsUrl(
  hostHeader: string | undefined,
  forwardedHostHeader: string | string[] | undefined,
  forwardedProtoHeader: string | string[] | undefined,
  configuredUrl: string | undefined
): string {
  const requestAuthority = normalizeAuthorityHeader(forwardedHostHeader) ?? normalizeAuthorityHeader(hostHeader);
  const requestHost = requestAuthority ? stripPortFromHost(requestAuthority) : null;
  const forwardedProto = Array.isArray(forwardedProtoHeader) ? forwardedProtoHeader[0] : forwardedProtoHeader;
  const wsProtocol = forwardedProto === "https" ? "wss" : "ws";
  const proxyUrl = `${wsProtocol}://${requestAuthority ?? "localhost"}/livekit`;

  if (!configuredUrl) {
    return proxyUrl;
  }

  if (isRelativeServiceUrl(configuredUrl)) {
    return `${wsProtocol}://${requestAuthority ?? "localhost"}${normalizeRelativeServiceUrl(configuredUrl)}`;
  }

  try {
    const parsed = new URL(configuredUrl);

    if (isLoopbackHost(parsed.hostname)) {
      return proxyUrl;
    }

    if (!requestHost || !isLoopbackHost(parsed.hostname) || isLoopbackHost(requestHost)) {
      return configuredUrl;
    }

    parsed.protocol = `${wsProtocol}:`;
    parsed.hostname = requestHost;
    parsed.port = parsed.port || "7880";
    return parsed.toString();
  } catch {
    return `${wsProtocol}://${requestHost ?? "localhost"}:7880`;
  }
}

function normalizeAuthorityHeader(value: string | string[] | undefined): string | null {
  const rawValue = Array.isArray(value) ? value[0] : value;

  if (!rawValue) {
    return null;
  }

  const firstValue = rawValue.split(",")[0]?.trim();

  if (!firstValue) {
    return null;
  }

  return firstValue || null;
}

function stripPortFromHost(host: string): string {
  return host.replace(/:\d+$/, "");
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "0.0.0.0" || normalized === "::1" || normalized === "[::1]";
}

function isRelativeServiceUrl(value: string): boolean {
  return !/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(value.trim());
}

function normalizeRelativeServiceUrl(value: string): string {
  const trimmed = value.trim();

  if (!trimmed || trimmed === "/") {
    return "/";
  }

  return trimmed.startsWith("/") ? trimmed.replace(/\/+$/, "") : `/${trimmed.replace(/\/+$/, "")}`;
}

function resolveTurnTlsOverride(domainValue: string | undefined, portValue: string | undefined): TurnTlsOverride | undefined {
  const domain = optionalString(domainValue);
  const port = parsePort(portValue);

  if (!domain || !port || port === 443) {
    return undefined;
  }

  return {
    domain,
    port,
    url: `turns:${domain}:${port}?transport=tcp`,
  };
}

function parsePort(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const parsed = Number.parseInt(value.trim(), 10);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return null;
  }

  return parsed;
}