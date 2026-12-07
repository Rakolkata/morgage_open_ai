import { NextResponse } from "next/server";

export const runtime = "nodejs";

const FASTAPI_URL = (
  process.env.FASTAPI_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

export async function GET() {
  try {
    const response = await fetch(`${FASTAPI_URL}/health`, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });

    const data = await response.json().catch(() => null);

    if (response.ok) {
      return NextResponse.json({
        success: true,
        running: true,
        status: "online",
        backend_url: FASTAPI_URL,
        backend: data,
      });
    }

    return NextResponse.json(
      {
        success: false,
        running: false,
        status: "unhealthy",
        backend_url: FASTAPI_URL,
        status_code: response.status,
        backend: data,
      },
      { status: 503 }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        running: false,
        status: "offline",
        backend_url: FASTAPI_URL,
        error:
          error instanceof Error
            ? error.message
            : "Backend is not reachable.",
      },
      { status: 503 }
    );
  }
}
