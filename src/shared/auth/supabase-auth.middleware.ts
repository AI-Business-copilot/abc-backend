import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { RequestOptions as HttpsRequestOptions } from "node:https";

/** https.options cho phép `servername` (SNI) dù type gốc khai báo ở tls. */
type SecureRequestOptions = HttpsRequestOptions & { servername?: string };

import type { NextFunction, Request, Response } from "express";

import { HttpError } from "../http/http-error";
import { prisma } from "../infrastructure/database/prisma.client";

export interface AuthenticatedIdentity {
  id: string;
  email: string;
  emailVerified: boolean;
  metadata: Record<string, unknown>;
}

declare global {
  namespace Express {
    interface Request {
      identity?: AuthenticatedIdentity;
    }
  }
}

interface SupabaseAuthUser {
  id?: unknown;
  email?: unknown;
  email_confirmed_at?: unknown;
  confirmed_at?: unknown;
  user_metadata?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `GET /auth/v1/user` là một round-trip mạng cho MỌI request API. Khi đường ra
 * Supabase mất gói, mỗi request treo tới hết timeout rồi trả 503.
 * Cache ngắn theo token cắt phần lớn round-trip đó; token bị thu hồi vẫn được
 * chấp nhận tối đa IDENTITY_CACHE_TTL_MS.
 */
const IDENTITY_CACHE_TTL_MS = 60_000;
const AUTH_DNS_TIMEOUT_MS = 3_000;
const AUTH_DNS_CACHE_TTL_MS = 300_000;
const AUTH_ADDRESS_TIMEOUT_MS = 1_500;
const AUTH_ADDRESS_PASSES = 2;
const IDENTITY_CACHE_MAX_ENTRIES = 500;

interface CachedIdentity {
  identity: AuthenticatedIdentity;
  expiresAt: number;
}

const identityCache = new Map<string, CachedIdentity>();

function tokenCacheKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function readCachedIdentity(token: string): AuthenticatedIdentity | null {
  const key = tokenCacheKey(token);
  const hit = identityCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    identityCache.delete(key);
    return null;
  }
  // Đẩy entry vừa dùng xuống cuối để Map xấp xỉ thứ tự LRU.
  identityCache.delete(key);
  identityCache.set(key, hit);
  return hit.identity;
}

function writeCachedIdentity(token: string, identity: AuthenticatedIdentity): void {
  if (identityCache.size >= IDENTITY_CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [key, entry] of identityCache) {
      if (entry.expiresAt <= now) identityCache.delete(key);
    }
    while (identityCache.size >= IDENTITY_CACHE_MAX_ENTRIES) {
      const oldest = identityCache.keys().next();
      if (oldest.done) break;
      identityCache.delete(oldest.value);
    }
  }
  identityCache.set(tokenCacheKey(token), {
    identity,
    expiresAt: Date.now() + IDENTITY_CACHE_TTL_MS,
  });
}

interface AuthReply {
  status: number;
  body: unknown;
}

let dnsCache: { host: string; addresses: string[]; expiresAt: number } | null = null;
// Nhớ địa chỉ vừa thành công để các request sau không phải thử lại địa chỉ hỏng.
let preferredAddress: string | null = null;

/**
 * `*.supabase.co` trả về nhiều bản ghi A và chỉ một phần trong đó đi được từ
 * mạng hiện tại. `fetch`/undici tự chọn địa chỉ nên khi gặp địa chỉ hỏng là treo
 * tới hết timeout. Ta tự resolve rồi thử lần lượt từng địa chỉ với SNI đúng.
 */
async function resolveAuthAddresses(hostname: string): Promise<string[]> {
  if (dnsCache && dnsCache.host === hostname && dnsCache.expiresAt > Date.now()) {
    return dnsCache.addresses;
  }

  const addresses = await Promise.race([
    lookup(hostname, { all: true, family: 4 }).then((rows) => rows.map((row) => row.address)),
    new Promise<string[]>((_resolve, reject) => {
      setTimeout(() => reject(new Error("DNS lookup timed out")), AUTH_DNS_TIMEOUT_MS);
    }),
  ]);

  if (addresses.length === 0) {
    throw new Error(`No IPv4 address for ${hostname}`);
  }

  dnsCache = { host: hostname, addresses, expiresAt: Date.now() + AUTH_DNS_CACHE_TTL_MS };
  return addresses;
}

/** Gọi thẳng một địa chỉ IP nhưng vẫn giữ SNI + Host để TLS hợp lệ. */
function requestAddress(
  address: string,
  target: URL,
  headers: Record<string, string>,
): Promise<AuthReply> {
  return new Promise((resolve, reject) => {
    const secure = target.protocol === "https:";
    const send = secure ? httpsRequest : httpRequest;

    const req = send(
      {
        host: address,
        port: target.port || (secure ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: { ...headers, Host: target.host },
        servername: secure ? target.hostname : undefined,
        agent: false,
        timeout: AUTH_ADDRESS_TIMEOUT_MS,
      } as SecureRequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: unknown = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = null;
          }
          const status = res.statusCode ?? 0;
          // Chỉ ghi nhớ địa chỉ khi phản hồi hợp lệ, tránh ghim vào IP đang lỗi.
          if (status > 0 && status < 500) {
            preferredAddress = address;
          }
          resolve({ status, body });
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timed out after ${AUTH_ADDRESS_TIMEOUT_MS}ms connecting to ${address}`));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Thử từng địa chỉ, lặp lại toàn bộ danh sách một lần nếu tất cả đều hỏng.
 * Tổng thời gian xấu nhất: 3s x số địa chỉ x 2 vòng.
 */
async function requestSupabaseUser(
  supabaseUrl: string,
  anonKey: string,
  token: string,
): Promise<AuthReply> {
  const target = new URL("/auth/v1/user", supabaseUrl);
  const headers = {
    apikey: anonKey,
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };

  const addresses = await resolveAuthAddresses(target.hostname);
  const ordered =
    preferredAddress && addresses.includes(preferredAddress)
      ? [preferredAddress, ...addresses.filter((address) => address !== preferredAddress)]
      : addresses;
  let lastError: unknown;

  for (let pass = 0; pass < AUTH_ADDRESS_PASSES; pass += 1) {
    for (const address of ordered) {
      try {
        const reply = await requestAddress(address, target, headers);
        // 5xx là sự cố tạm thời: thử địa chỉ kế tiếp thay vì trả lỗi ngay.
        if (reply.status >= 500) {
          lastError = new Error(`Supabase Auth returned ${reply.status} via ${address}`);
          continue;
        }
        return reply;
      } catch (error) {
        lastError = error;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Supabase Auth request failed");
}

export async function requireSupabaseIdentity(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const authorization = req.header("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

    if (!token) {
      // Chỉ dùng trong môi trường phát triển/test. Ở production header này cho
      // phép mạo danh bất kỳ user nào nên phải chặn.
      const testAuthId =
        process.env.NODE_ENV === "production" ? undefined : req.header("x-test-auth-id");
      if (testAuthId) {
        const existing = await prisma.user.findUnique({
          where: { authUserId: testAuthId },
          select: { email: true },
        });
        req.identity = {
          id: testAuthId,
          email: existing?.email || req.header("x-test-email") || `test_${testAuthId}@example.com`,
          emailVerified: true,
          metadata: {},
        };
        return next();
      }
      throw new HttpError(401, "A Supabase access token is required.");
    }

    const supabaseUrl = process.env.SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      throw new HttpError(503, "Supabase Auth is not configured on the server.");
    }

    const cachedIdentity = readCachedIdentity(token);
    if (cachedIdentity) {
      req.identity = cachedIdentity;
      return next();
    }

    let reply: AuthReply;
    try {
      reply = await requestSupabaseUser(supabaseUrl, anonKey, token);
    } catch {
      throw new HttpError(503, "Supabase Auth could not be reached.");
    }

    if (reply.status === 401 || reply.status === 403) {
      throw new HttpError(401, "The Supabase access token is invalid or expired.");
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw new HttpError(503, "Supabase Auth could not validate the access token.");
    }

    const body = reply.body;
    if (!isRecord(body)) {
      throw new HttpError(503, "Supabase Auth returned an invalid user response.");
    }

    const authUser = body as SupabaseAuthUser;
    if (typeof authUser.id !== "string" || typeof authUser.email !== "string") {
      throw new HttpError(401, "The authenticated Supabase account has no email address.");
    }

    const metadata = isRecord(authUser.user_metadata) ? authUser.user_metadata : {};
    const identity: AuthenticatedIdentity = {
      id: authUser.id,
      email: authUser.email.trim().toLowerCase(),
      emailVerified: Boolean(authUser.email_confirmed_at || authUser.confirmed_at),
      metadata,
    };
    writeCachedIdentity(token, identity);
    req.identity = identity;

    next();
  } catch (error) {
    next(error);
  }
}
