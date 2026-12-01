import { redirect } from "next/navigation";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { addLogFields } from "@/lib/log/context";
import { wasLogged } from "@/lib/log/logger";
import { loggedAction, track } from "@/lib/log/track";

const lines = vi.hoisted(() => [] as { level: string; fields: Record<string, unknown>; event: string }[]);

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-vercel-id": "sin1::test" }) }));

vi.mock("@/lib/log/logger", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/log/logger")>();
  const record = (level: string) => (fields: Record<string, unknown>, event: string) => lines.push({ level, fields, event });
  return { ...actual, log: { info: record("info"), warn: record("warn"), error: record("error") } };
});

class PermissionDeniedError extends Error {
  constructor(readonly permission: string) {
    super("You do not have permission to do this.");
    this.name = "PermissionDeniedError";
  }
}

const formError = { status: "error", message: "Please fix the highlighted fields.", errors: {} };

beforeEach(() => {
  lines.length = 0;
});

describe("track", () => {
  it("logs a denial a form action returns as denied, not rejected", async () => {
    await track("roles.update", "action", "r1", async () => {
      addLogFields({ deniedPermission: "roles.update" }); // what deniedState() does
      return formError;
    });
    expect(lines).toEqual([
      expect.objectContaining({ level: "warn", event: "roles.update", fields: expect.objectContaining({ outcome: "denied", deniedPermission: "roles.update" }) }),
    ]);
  });

  it("logs a thrown permission denial as denied, with its permission, and marks it logged", async () => {
    const error = new PermissionDeniedError("attendance.kiosk");
    await expect(track("attendance.startKioskMode", "action", "r2", async () => Promise.reject(error))).rejects.toBe(error);
    expect(lines[0]).toMatchObject({ level: "warn", fields: { outcome: "denied", deniedPermission: "attendance.kiosk" } });
    expect(wasLogged(error)).toBe(true);
  });

  it("logs invalid input as rejected", async () => {
    await track("members.createMember", "action", "r3", async () => formError);
    expect(lines[0]).toMatchObject({ level: "info", fields: { outcome: "rejected", status: "error" } });
  });

  it("logs a redirect as redirect, not as an error", async () => {
    await expect(track("members.createMember", "action", "r4", async () => redirect("/members/1"))).rejects.toThrow();
    expect(lines[0]).toMatchObject({ level: "info", fields: { outcome: "redirect" } });
  });

  it("logs an unexpected error at error level and marks it logged", async () => {
    const error = new Error("boom");
    await expect(track("stock.createSale", "action", "r5", async () => Promise.reject(error))).rejects.toBe(error);
    expect(lines[0]).toMatchObject({ level: "error", fields: { outcome: "error", err: error } });
    expect(wasLogged(error)).toBe(true);
  });
});

describe("loggedAction", () => {
  it("logs only the picked ids, accepting Better Auth user ids", async () => {
    const setUserActive = loggedAction(
      "access.setUserActive",
      async (userId: string, isActive: boolean) => ({ userId, isActive }),
      (userId) => ({ targetUserId: userId }),
    );
    await setUserActive("HAfFcqXCXqdnxwHKHjCIWwGLUod2UNom", false);
    expect(lines[0]?.fields).toMatchObject({ targetUserId: "HAfFcqXCXqdnxwHKHjCIWwGLUod2UNom" });
    expect(lines[0]?.fields).not.toHaveProperty("isActive");
  });

  it("logs a picked value that is not an id as [invalid]", async () => {
    const deleteRole = loggedAction("access.deleteRole", async (roleId: string) => ({ ok: roleId.length > 0 }), (roleId) => ({ roleId }));
    await deleteRole("not an id; drop table");
    expect(lines[0]?.fields).toMatchObject({ roleId: "[invalid]" });
  });

  it("never logs an argument it was not told to pick", async () => {
    const verifyExitPassword = loggedAction("attendance.verifyExitPassword", async (password: string) => ({ ok: password === "" }));
    await verifyExitPassword("550e8400-e29b-41d4-a716-446655440000");
    expect(JSON.stringify(lines)).not.toContain("550e8400");
  });
});
