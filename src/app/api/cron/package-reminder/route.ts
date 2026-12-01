import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { addLogFields } from "@/lib/log/context";
import { requestIdOf, track } from "@/lib/log/track";
import { sendLowVisitsReminders } from "@/lib/whatsapp/low-visits-reminders";

/**
 * `GET /api/cron/package-reminder` sends the "few visits left" WhatsApp
 * reminders. Vercel Cron calls it once a day (see `vercel.json`) with
 * `Authorization: Bearer <CRON_SECRET>`. Nobody is signed in on that call, so
 * the secret is the only gate: without `CRON_SECRET` set, every call is refused.
 * Each run logs one `cron.packageReminder` line with its counts.
 */
export async function GET(request: NextRequest) {
  return track("cron.packageReminder", "cron", requestIdOf(request.headers), async () => {
    const secret = process.env.CRON_SECRET;
    if (!secret || !sameText(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) {
      return new NextResponse("Unauthorized", { status: 401 });
    }
    const run = await sendLowVisitsReminders();
    addLogFields(run);
    return NextResponse.json(run);
  });
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
