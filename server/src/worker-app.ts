import type { D1Database } from "@cloudflare/workers-types";
import { plannerUser, type AccountsService, type PlannerUser } from "./accounts.js";

export interface WorkerEnv {
  DB: D1Database;
  ACCOUNTS: AccountsService;
  CORS_ORIGINS: string;
}

export interface WorkerRequest {
  params: Record<string, string>;
  body: Record<string, unknown>;
  ip: string;
  origin: string | null;
  /** Who is signed in, from the login cookie that Voedgoem and CommonTime share. */
  session: { token: string | null; user: PlannerUser | null; userId?: string };
  env: WorkerEnv;
}

export interface WorkerResponse {
  status(code: number): this;
  json(value: unknown): this;
  end(): this;
  /** Passes on a Set-Cookie value made by the accounts service. */
  setCookie(cookie: string): this;
}

type NextFunction = (error?: unknown) => void;
type Handler = (request: WorkerRequest, response: WorkerResponse, next: NextFunction) => unknown;
type Route = { method: string; pattern: RegExp; keys: string[]; handlers: Handler[] };

const COOKIE_NAME = "voedgoem_session";
const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function readSessionToken(request: Request): string | null {
  const cookies = (request.headers.get("Cookie") || "").split(";").map(value => value.trim());
  return cookies.find(value => value.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1) || null;
}

class ResponseBuilder implements WorkerResponse {
  statusCode = 200;
  body: string | null = null;
  headers = new Headers();
  cookie: string | null = null;

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  json(value: unknown): this {
    this.headers.set("Content-Type", "application/json; charset=utf-8");
    this.body = JSON.stringify(value);
    return this;
  }

  end(): this {
    this.body = null;
    return this;
  }

  setCookie(cookie: string): this {
    this.cookie = cookie;
    return this;
  }
}

function routePattern(path: string): { pattern: RegExp; keys: string[] } {
  const keys: string[] = [];
  const parts = path.split("/").map(part => {
    if (part.startsWith(":")) {
      keys.push(part.slice(1));
      return "([^/]+)";
    }
    return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return { pattern: new RegExp(`^${parts.join("/")}/?$`), keys };
}

export class WorkerApp {
  private readonly routes: Route[] = [];

  get(path: string, ...handlers: Handler[]): void { this.add("GET", path, handlers); }
  post(path: string, ...handlers: Handler[]): void { this.add("POST", path, handlers); }
  put(path: string, ...handlers: Handler[]): void { this.add("PUT", path, handlers); }
  patch(path: string, ...handlers: Handler[]): void { this.add("PATCH", path, handlers); }
  delete(path: string, ...handlers: Handler[]): void { this.add("DELETE", path, handlers); }

  private add(method: string, path: string, handlers: Handler[]): void {
    this.routes.push({ method, ...routePattern(path), handlers });
  }

  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const origin = request.headers.get("Origin");
    const allowedOrigins = new Set(env.CORS_ORIGINS.split(",").map(value => value.trim()).filter(Boolean));
    if (origin && !allowedOrigins.has(origin)) return Response.json({ error: "Origin is not allowed." }, { status: 403 });

    const corsHeaders = new Headers({ Vary: "Origin" });
    if (origin) {
      corsHeaders.set("Access-Control-Allow-Origin", origin);
      corsHeaders.set("Access-Control-Allow-Credentials", "true");
    }
    if (request.method === "OPTIONS") {
      corsHeaders.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      corsHeaders.set("Access-Control-Allow-Headers", "Content-Type");
      corsHeaders.set("Access-Control-Max-Age", "86400");
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    let body: Record<string, unknown> = {};
    if (request.method !== "GET" && request.method !== "HEAD") {
      const rawBody = await request.text();
      if (encoder.encode(rawBody).byteLength > 100 * 1024) {
        return Response.json({ error: "Request body is too large." }, { status: 413, headers: corsHeaders });
      }
      if (rawBody) {
        try {
          const parsed: unknown = JSON.parse(rawBody);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
          body = parsed as Record<string, unknown>;
        } catch {
          return Response.json({ error: "Request body must be a JSON object." }, { status: 400, headers: corsHeaders });
        }
      }
    }

    const url = new URL(request.url);
    const route = this.routes.find(candidate => candidate.method === request.method && candidate.pattern.test(url.pathname));
    if (!route) return Response.json({ error: "Not found." }, { status: 404, headers: corsHeaders });
    const match = route.pattern.exec(url.pathname);
    if (!match) return Response.json({ error: "Not found." }, { status: 404, headers: corsHeaders });
    const params: Record<string, string> = {};
    try {
      route.keys.forEach((key, index) => { params[key] = decodeURIComponent(match[index + 1]); });
    } catch {
      return Response.json({ error: "Invalid URL parameter." }, { status: 400, headers: corsHeaders });
    }

    const token = readSessionToken(request);
    let user: PlannerUser | null = null;
    try {
      const account = token ? await env.ACCOUNTS.session(token) : null;
      if (account) user = await plannerUser(env.DB, account);
    } catch (error) {
      console.error("Reading the session failed", error);
      return Response.json({ error: "Your account could not be loaded. Please try again." }, { status: 503, headers: corsHeaders });
    }
    const apiRequest: WorkerRequest = {
      params,
      body,
      ip: request.headers.get("CF-Connecting-IP") || "unknown",
      origin,
      session: { token, user, userId: user?.id },
      env
    };
    const apiResponse = new ResponseBuilder();

    try {
      let position = 0;
      const invoke = async (): Promise<void> => {
        if (position >= route.handlers.length || apiResponse.body !== null || apiResponse.statusCode === 204) return;
        const handler = route.handlers[position++];
        let nextCalled = false;
        let nextError: unknown;
        await handler(apiRequest, apiResponse, error => {
          if (error !== undefined) nextError = error;
          else nextCalled = true;
        });
        if (nextError !== undefined) throw nextError;
        if (nextCalled) await invoke();
      };
      await invoke();
    } catch (error) {
      console.error("Worker request failed", error);
      apiResponse.status(500).json({ error: "An unexpected server error occurred." });
    }

    if (apiResponse.cookie) corsHeaders.append("Set-Cookie", apiResponse.cookie);
    apiResponse.headers.forEach((value, key) => corsHeaders.set(key, value));
    return new Response(apiResponse.body, { status: apiResponse.statusCode, headers: corsHeaders });
  }
}

export function rateLimit(limit: number, windowMs: number): Handler {
  return async (request, response, next) => {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(request.ip));
    const identifier = `${limit}:${windowMs}:${toBase64Url(new Uint8Array(digest))}`;
    const now = Date.now();
    const result = await request.env.DB.prepare(
      'INSERT INTO "WorkerRateLimit" ("identifier", "count", "resetAt") VALUES (?1, 1, ?2) ON CONFLICT("identifier") DO UPDATE SET "count" = CASE WHEN "resetAt" <= ?3 THEN 1 ELSE "count" + 1 END, "resetAt" = CASE WHEN "resetAt" <= ?3 THEN ?2 ELSE "resetAt" END RETURNING "count"'
    ).bind(identifier, now + windowMs, now).first<{ count: number }>();
    if (!result || result.count > limit) {
      response.status(429).json({ error: "Too many requests. Please try again later." });
      return;
    }
    next();
  };
}
