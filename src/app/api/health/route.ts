import { existsSync, statSync, statfsSync } from "node:fs";
import { dirname } from "node:path";

import { databasePath, getDb } from "@/lib/db";

import pkg from "../../../../package.json";

/*
  GET /api/health — liveness for the monitoring hub. No session, no cache.

  Contract shared by every project the hub watches:
    { status: "ok" | "degraded" | "down", version, uptimeSec,
      checks: { <name>: { status, latencyMs?, error? } } }
  HTTP 503 only when the site cannot serve (the database is gone); a full
  disk or an oversized WAL is "degraded" — pages still render, but the next
  editor save or the next backup will not.

  Errors are reported as short codes only. The database path, file names and
  driver messages never leave the box.

  Not locale-prefixed: src/proxy.ts excludes `api` from its matcher.
*/

export const dynamic = "force-dynamic";

type Status = "ok" | "degraded" | "down";
type Component = { status: Status; latencyMs?: number; error?: string; [k: string]: unknown };

const startedAt = Date.now();
const MB = 1024 * 1024;
const WAL_WARN_MB = 256;
const DISK_WARN_MB = 1024;

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "error";
}

function checkDb(): Component {
  const t0 = performance.now();
  try {
    getDb().prepare("SELECT 1").get();
    const path = databasePath();
    const wal = `${path}-wal`;
    const walMb = existsSync(wal) ? Math.round((statSync(wal).size / MB) * 10) / 10 : 0;
    const sizeMb = existsSync(path) ? Math.round((statSync(path).size / MB) * 10) / 10 : undefined;
    const latencyMs = Math.round(performance.now() - t0);
    if (walMb > WAL_WARN_MB) return { status: "degraded", error: "wal_too_large", latencyMs, sizeMb, walMb };
    return { status: "ok", latencyMs, sizeMb, walMb };
  } catch (e) {
    return { status: "down", error: errorCode(e) };
  }
}

function checkDisk(): Component | null {
  try {
    const st = statfsSync(dirname(databasePath()));
    const freeMb = Math.round((st.bavail * st.bsize) / MB);
    return freeMb < DISK_WARN_MB ? { status: "degraded", error: "low_disk", freeMb } : { status: "ok", freeMb };
  } catch {
    return null;
  }
}

export function GET(): Response {
  const db = checkDb();
  const disk = checkDisk();
  const checks: Record<string, Component> = disk ? { db, disk } : { db };

  const statuses = Object.values(checks).map((c) => c.status);
  const status: Status = statuses.includes("down") ? "down" : statuses.includes("degraded") ? "degraded" : "ok";

  return Response.json(
    {
      status,
      version: process.env.APP_VERSION ?? pkg.version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      checks,
    },
    { status: status === "down" ? 503 : 200, headers: { "Cache-Control": "no-store" } },
  );
}
