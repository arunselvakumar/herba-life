import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { serializeError } from "./serialize-error";

const SECRET = "9876543210";

function postgresError(detail: string) {
  return Object.assign(new Error('duplicate key value violates unique constraint "member_mobile_key"'), {
    severity: "ERROR",
    code: "23505",
    constraint: "member_mobile_key",
    table: "member",
    detail,
  });
}

function queryError(params: unknown[], cause?: unknown) {
  return new DrizzleQueryError('insert into "member" ("first_name", "mobile") values ($1, $2)', params, cause as Error);
}

/** Everything the serialized error would put in a log line. */
function logged(error: unknown): string {
  return JSON.stringify(serializeError(error));
}

describe("serializeError", () => {
  it("keeps the message and stack of an ordinary error", () => {
    const result = serializeError(new Error("plain failure")) as { message: string; stack: string };
    expect(result.message).toBe("plain failure");
    expect(result.stack).toContain("plain failure");
  });

  it("reduces a Drizzle error to its type and Postgres codes", () => {
    const error = queryError(["Asha", SECRET], postgresError(`Key (mobile)=(${SECRET}) already exists.`));
    expect(serializeError(error)).toMatchObject({
      type: "DrizzleQueryError",
      message: "Database query failed",
      code: "23505",
      constraint: "member_mobile_key",
      table: "member",
    });
    expect(logged(error)).not.toContain(SECRET);
    expect(logged(error)).not.toContain("Asha");
  });

  it("withholds a Drizzle error that has no Postgres cause", () => {
    expect(logged(queryError(["Asha", SECRET]))).not.toContain(SECRET);
  });

  it("withholds an application error that wraps a database error", () => {
    const error = new Error("Insert failed", { cause: queryError([SECRET], postgresError(SECRET)) });
    expect(serializeError(error)).toMatchObject({ message: "Database query failed", code: "23505" });
    expect(logged(error)).not.toContain(SECRET);
  });

  it("keeps a multiline value shaped like a stack frame out of the stack", () => {
    const value = `Alice\n    at private-example-value (${SECRET})`;
    const error = queryError([value, SECRET], postgresError(SECRET));
    const result = serializeError(error) as { stack?: string };
    expect(logged(error)).not.toContain("private-example-value");
    expect(logged(error)).not.toContain(SECRET);
    expect(result.stack).toMatch(/^\s+at /);
  });

  it("drops the stack when its header cannot be matched exactly", () => {
    const error = postgresError(SECRET);
    error.stack = `Error: something else\n    at private-example-value (${SECRET})`;
    expect(serializeError(error)).not.toHaveProperty("stack");
  });

  it("withholds a database error buried past the linked-error limit", () => {
    let error: Error = queryError([SECRET], postgresError(SECRET));
    for (let i = 0; i < 40; i++) error = new Error(`layer ${i}`, { cause: error });
    expect(logged(error)).not.toContain(SECRET);
    expect(serializeError(error)).toMatchObject({ message: expect.stringContaining("withheld") });
  });

  it("withholds a database error inside an AggregateError", () => {
    const error = new AggregateError([new Error("fine"), queryError([SECRET], postgresError(SECRET))], "several failed");
    expect(logged(error)).not.toContain(SECRET);
  });

  it("stops on a cause that loops back", () => {
    const first = new Error("first");
    const second = new Error("second", { cause: first });
    (first as Error & { cause?: unknown }).cause = second;
    expect(() => serializeError(first)).not.toThrow();
  });
});
