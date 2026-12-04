import { describe, expect, it } from "vitest";
import type { Role } from "@conflux/permissions";
import { defaultOrganization } from "./projectRoutes";

const tenant = (roles: Record<string, Role>) => ({ orgIds: Object.keys(roles), orgRoles: new Map(Object.entries(roles)) });

describe("where a new project goes when no organization is given", () => {
  it("the only organization", () => {
    expect(defaultOrganization(tenant({ org_a: "owner" }))).toBe("org_a");
    expect(defaultOrganization(tenant({}))).toBeUndefined();
  });

  it("your own workspace after joining a teammate's project (member there cannot create projects)", () => {
    expect(defaultOrganization(tenant({ org_mine: "owner", org_teammate: "member" }))).toBe("org_mine");
  });

  it("the one you own when several allow it", () => {
    expect(defaultOrganization(tenant({ org_team: "developer", org_mine: "owner" }))).toBe("org_mine");
  });

  it("asks when it is still ambiguous", () => {
    expect(() => defaultOrganization(tenant({ org_a: "owner", org_b: "owner" }))).toThrow(/Choose the organization/);
    expect(() => defaultOrganization(tenant({ org_a: "developer", org_b: "admin" }))).toThrow(/Choose the organization/);
    expect(() => defaultOrganization(tenant({ org_a: "member", org_b: "member" }))).toThrow(/Choose the organization/);
  });
});
