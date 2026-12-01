"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { member, memberCheckin, memberPackage } from "@/db/schema";
import { permissionFor, requirePermission } from "@/lib/access/guards";
import type { FormState } from "./form-state";
import { activePlan, confirmPackage, enrolmentValues, hasAnyMeasurement, insertMember, invalid, welcomeMember } from "./intake";
import {
  checkinSchema,
  memberSchema,
  flattenErrors,
  formDataToObject,
  intakeSchema,
  packageSchema,
  packageStatusSchema,
} from "./validation";
import { addLogFields } from "@/lib/log/context";
import { loggedAction } from "@/lib/log/track";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertId(id: string): string {
  if (!UUID.test(id)) throw new Error("Invalid id");
  return id;
}

export const createMember = loggedAction("members.createMember", async function createMember(_prev: FormState, formData: FormData): Promise<FormState> {
  const guard = await permissionFor("members.create");
  if (!guard.ok) return guard.state;
  const user = guard.user;
  const parsed = intakeSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) return invalid(flattenErrors(parsed.error));

  const pkg = parsed.data.package;
  const plan = pkg ? await activePlan(pkg.planId, "package.") : null;
  if (plan && "status" in plan) return plan;

  const created = await db.transaction((tx) => insertMember(tx, parsed.data, plan, user.id));
  addLogFields({ memberId: created.id });
  welcomeMember(created, parsed.data);

  revalidatePath("/members");
  revalidatePath("/dashboard");
  redirect(`/members/${created.id}`);
});

export const updateMember = loggedAction("members.updateMember", async function updateMember(memberId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const guard = await permissionFor("members.update");
  if (!guard.ok) return guard.state;
  const id = assertId(memberId);
  const parsed = memberSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) return invalid(flattenErrors(parsed.error));

  const { lastName, ...details } = parsed.data;
  const [updated] = await db
    .update(member)
    .set({ ...details, lastName: lastName ?? "" })
    .where(eq(member.id, id))
    .returning({ id: member.id });
  if (!updated) return { status: "error", message: "This member no longer exists.", errors: {} };

  revalidatePath("/members");
  revalidatePath(`/members/${id}`);
  revalidatePath("/dashboard");
  redirect(`/members/${id}`);
}, (memberId) => ({ memberId }));

export const deleteMember = loggedAction("members.deleteMember", async function deleteMember(memberId: string): Promise<void> {
  await requirePermission("members.delete");
  const id = assertId(memberId);
  await db.delete(member).where(eq(member.id, id));
  revalidatePath("/members");
  revalidatePath("/inquiries");
  revalidatePath("/dashboard");
  redirect("/members");
}, (memberId) => ({ memberId }));

export const addCheckin = loggedAction("members.addCheckin", async function addCheckin(memberId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const guard = await permissionFor("members.followups");
  if (!guard.ok) return guard.state;
  const user = guard.user;
  const id = assertId(memberId);
  const parsed = checkinSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) return invalid(flattenErrors(parsed.error));

  const { recordedOn, remarks, ...measurements } = parsed.data;
  if (!hasAnyMeasurement(measurements) && !remarks) {
    return invalid({ _form: ["Enter at least one measurement or a remark."] });
  }

  await db.insert(memberCheckin).values({
    ...measurements,
    memberId: id,
    recordedOn,
    remarks,
    recordedBy: user.id,
  });

  revalidatePath(`/members/${id}`);
  revalidatePath("/members");
  revalidatePath("/dashboard");
  return { status: "success", message: "Follow-up recorded." };
}, (memberId) => ({ memberId }));

export const deleteCheckin = loggedAction("members.deleteCheckin", async function deleteCheckin(memberId: string, checkinId: string): Promise<void> {
  await requirePermission("members.followups");
  const id = assertId(memberId);
  await db
    .delete(memberCheckin)
    .where(and(eq(memberCheckin.id, assertId(checkinId)), eq(memberCheckin.memberId, id)));
  revalidatePath(`/members/${id}`);
  revalidatePath("/members");
  revalidatePath("/dashboard");
}, (memberId, checkinId) => ({ memberId, checkinId }));

export const createPackage = loggedAction("members.createPackage", async function createPackage(memberId: string, _prev: FormState, formData: FormData): Promise<FormState> {
  const guard = await permissionFor("members.packages");
  if (!guard.ok) return guard.state;
  const user = guard.user;
  const id = assertId(memberId);
  const parsed = packageSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) return invalid(flattenErrors(parsed.error));

  const plan = await activePlan(parsed.data.planId);
  if ("status" in plan) return plan;

  const enrolment = enrolmentValues(plan, parsed.data);
  await db.insert(memberPackage).values({ ...enrolment, memberId: id, createdBy: user.id });
  confirmPackage(id, enrolment);

  revalidatePath(`/members/${id}`);
  revalidatePath("/members");
  revalidatePath("/dashboard");
  redirect(`/members/${id}`);
}, (memberId) => ({ memberId }));

export const setPackageStatus = loggedAction("members.setPackageStatus", async function setPackageStatus(memberId: string, packageId: string, status: string): Promise<void> {
  await requirePermission("members.packages");
  const id = assertId(memberId);
  const parsedStatus = packageStatusSchema.parse(status);
  await db
    .update(memberPackage)
    .set({ status: parsedStatus })
    .where(and(eq(memberPackage.id, assertId(packageId)), eq(memberPackage.memberId, id)));
  revalidatePath(`/members/${id}`);
  revalidatePath("/members");
  revalidatePath("/dashboard");
}, (memberId, packageId) => ({ memberId, packageId }));

export const deletePackage = loggedAction("members.deletePackage", async function deletePackage(memberId: string, packageId: string): Promise<void> {
  await requirePermission("members.packages");
  const id = assertId(memberId);
  await db
    .delete(memberPackage)
    .where(and(eq(memberPackage.id, assertId(packageId)), eq(memberPackage.memberId, id)));
  revalidatePath(`/members/${id}`);
  revalidatePath("/members");
  revalidatePath("/dashboard");
}, (memberId, packageId) => ({ memberId, packageId }));
