"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { after } from "next/server";
import { db } from "@/db";
import { member } from "@/db/schema";
import { auth } from "@/lib/auth";
import { toDay } from "@/lib/members/dates";
import { describeVisitsLeft } from "@/lib/members/format";
import type { FormState } from "@/lib/members/form-state";
import { can } from "@/lib/access/can";
import { PermissionDeniedError, permissionFor, requirePermission } from "@/lib/access/guards";
import { requireSession } from "@/lib/session";
import { checkInMessage } from "@/lib/whatsapp/messages";
import { sendWhatsApp } from "@/lib/whatsapp/send";
import { KIOSK_MARKER_COOKIE } from "./constants";
import { exitRetryAfterSeconds, findKioskLock, lockKiosk, registerFailedExit, unlockKiosk } from "./kiosk-lock";
import { countDay, countVisits, findKioskMemberIdsByMobile } from "./queries";
import { mobileNeedle } from "./search";
import { combineDayAndTime, formatTime } from "./time";
import {
  exitPasswordSchema,
  flattenErrors,
  formDataToObject,
  manualAttendanceSchema,
  memberIdSchema,
  type FieldErrors,
} from "./validation";
import { removeVisit, takeVisit } from "./visits";
import { addLogFields } from "@/lib/log/context";
import { loggedAction } from "@/lib/log/track";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function revalidateAttendance(memberId?: string) {
  revalidatePath("/attendance");
  revalidatePath("/attendance/kiosk");
  revalidatePath("/dashboard");
  if (memberId) revalidatePath(`/members/${memberId}`);
}

/** Sends the WhatsApp confirmation once the response is on its way, so nobody waits on it. */
function notifyCheckIn(
  found: { id: string; firstName: string; mobile: string | null },
  pkg: { packageName: string; visitsLeft: number },
  at: Date,
) {
  after(() =>
    sendWhatsApp({
      memberId: found.id,
      mobile: found.mobile,
      message: checkInMessage({
        firstName: found.firstName,
        at,
        packageName: pkg.packageName,
        visitsLeft: pkg.visitsLeft,
      }),
    }),
  );
}

export type KioskCheckInResult =
  | {
      status: "checked_in";
      firstName: string;
      time: string;
      visitsThisMonth: number;
      todayVisits: number;
      packageName: string;
      /** Visits left on that package after this one. */
      visitsLeft: number;
    }
  /** They have already checked in today, at `time`. One visit a day. */
  | { status: "already"; firstName: string; time: string; todayVisits: number }
  | { status: "no_package"; firstName: string }
  | { status: "error"; message: string };

/**
 * Self check-in from the tablet. A member can check in once a day: a second
 * try is told when they checked in and nothing is written. The package is
 * checked here as well as in the member list, because the kiosk's list can be
 * minutes old.
 */
export const kioskCheckIn = loggedAction("attendance.kioskCheckIn", async function kioskCheckIn(memberId: string): Promise<KioskCheckInResult> {
  const user = await requirePermission("attendance.kiosk");
  const parsedId = memberIdSchema.safeParse(memberId);
  if (!parsedId.success) return { status: "error", message: "That member could not be found." };

  const found = await db.query.member.findFirst({
    where: eq(member.id, parsedId.data),
    columns: { id: true, firstName: true, mobile: true },
  });
  if (!found) return { status: "error", message: "That member could not be found." };

  const now = new Date();
  const day = toDay(now);
  const outcome = await takeVisit({ memberId: found.id, at: now, day, source: "kiosk", recordedBy: user.id });
  if (outcome.status === "no_package") return { status: "no_package", firstName: found.firstName };
  if (outcome.status === "already") {
    const { visits } = await countDay(day);
    return { status: "already", firstName: found.firstName, time: formatTime(outcome.checkedInAt), todayVisits: visits };
  }
  notifyCheckIn(found, outcome, now);

  const [visitsThisMonth, { visits: todayVisits }] = await Promise.all([
    countVisits(found.id, `${day.slice(0, 7)}-01`, day),
    countDay(day),
  ]);
  revalidateAttendance(found.id);
  return {
    status: "checked_in",
    firstName: found.firstName,
    time: formatTime(now),
    visitsThisMonth,
    todayVisits,
    packageName: outcome.packageName,
    visitsLeft: outcome.visitsLeft,
  };
}, (memberId) => ({ memberId }));

/** Which kiosk members have a mobile containing the typed number. Returns ids only, never the numbers. */
export const findKioskMobileMatches = loggedAction("attendance.findKioskMobileMatches", async function findKioskMobileMatches(query: string): Promise<string[]> {
  await requirePermission("attendance.kiosk");
  const needle = mobileNeedle(query);
  return needle ? findKioskMemberIdsByMobile(needle, toDay(new Date())) : [];
});

function invalid(errors: FieldErrors): FormState {
  return { status: "error", message: "Please fix the highlighted fields.", errors };
}

/** Staff recording a visit by hand from the attendance page. */
export const recordAttendance = loggedAction("attendance.recordAttendance", async function recordAttendance(_prev: FormState, formData: FormData): Promise<FormState> {
  const guard = await permissionFor("attendance.record");
  if (!guard.ok) return guard.state;
  const user = guard.user;
  const parsed = manualAttendanceSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) return invalid(flattenErrors(parsed.error));

  const { memberId, day, time, note } = parsed.data;
  addLogFields({ memberId, backdated: day !== toDay(new Date()) });
  const at = combineDayAndTime(day, time);
  if (at.getTime() > Date.now() + 60_000) return invalid({ time: ["That time is in the future."] });

  const found = await db.query.member.findFirst({ where: eq(member.id, memberId), columns: { id: true, firstName: true, mobile: true } });
  if (!found) return invalid({ memberId: ["That member no longer exists."] });
  const isToday = day === toDay(new Date());

  const outcome = await takeVisit({ memberId, at, day, source: "manual", note, recordedBy: user.id });
  if (outcome.status === "no_package") {
    return invalid({ memberId: [`${found.firstName} has no package with visits left on that day.`] });
  }
  if (outcome.status === "already") {
    const when = `${isToday ? "today" : "on that day"} at ${formatTime(outcome.checkedInAt)}`;
    return invalid({ memberId: [`${found.firstName} has already checked in ${when}. Only one visit a day can be recorded.`] });
  }
  // The message says "thanks for coming in today", so a backdated visit gets none.
  if (isToday) notifyCheckIn(found, outcome, at);

  revalidateAttendance(memberId);
  return {
    status: "success",
    message: `${found.firstName} marked present at ${formatTime(at)}. ${describeVisitsLeft(outcome.visitsLeft)} on ${outcome.packageName}.`,
  };
});

export const deleteAttendance = loggedAction("attendance.deleteAttendance", async function deleteAttendance(id: string): Promise<void> {
  await requirePermission("attendance.delete");
  if (!UUID.test(id)) throw new Error("Invalid id");
  const removed = await removeVisit(id);
  revalidateAttendance(removed?.memberId);
}, (id) => ({ attendanceId: id }));

/** Puts this sign-in (this device only) into Attendance Mode. Safe to call twice. */
export const startKioskMode = loggedAction("attendance.startKioskMode", async function startKioskMode(): Promise<{ ok: true }> {
  const { user, sessionId } = await requireSession();
  if (!can(user, "attendance.kiosk")) throw new PermissionDeniedError("attendance.kiosk");
  await lockKiosk(sessionId, user.id);
  (await cookies()).set(KIOSK_MARKER_COOKIE, crypto.randomUUID(), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
  });
  return { ok: true };
});

/**
 * Leaving Attendance Mode asks the signed-in staff member for their password,
 * so a member at the tablet cannot wander into the admin screens. The check
 * uses the same hash verification as sign-in; the right password ends this
 * sign-in's lock. Wrong ones are counted on the lock, and after
 * `KIOSK_EXIT_MAX_ATTEMPTS` in a row the next try has to wait.
 */
export const verifyExitPassword = loggedAction("attendance.verifyExitPassword", async function verifyExitPassword(password: string): Promise<{ ok: boolean; retryAfterSeconds?: number }> {
  const { user, sessionId } = await requireSession();
  const lock = await findKioskLock(sessionId);
  if (lock) {
    const retryAfterSeconds = exitRetryAfterSeconds(lock, new Date());
    if (retryAfterSeconds > 0) return { ok: false, retryAfterSeconds };
  }

  const wrong = async () => {
    if (lock) await registerFailedExit(sessionId);
    return { ok: false };
  };

  const parsed = exitPasswordSchema.safeParse(password);
  if (!parsed.success) return wrong();

  const ctx = await auth.$context;
  const accounts = await ctx.internalAdapter.findAccounts(user.id);
  const credential = accounts.find((a) => a.providerId === "credential" && a.password);
  if (!credential?.password) return wrong();
  const ok = await ctx.password.verify({ hash: credential.password, password: parsed.data });
  if (!ok) return wrong();

  await unlockKiosk(sessionId);
  (await cookies()).delete(KIOSK_MARKER_COOKIE);
  return { ok: true };
});
