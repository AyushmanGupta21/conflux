import { describe, expect, it } from "vitest";
import { ROLES, canGrant, canInOrg, canInProject, hasRole, isRole } from "./index";

describe("role model", () => {
  it("orders roles from member to owner", () => {
    for (let i = 1; i < ROLES.length; i += 1) expect(hasRole(ROLES[i]!, ROLES[i - 1]!)).toBe(true);
    expect(hasRole("member", "developer")).toBe(false);
  });

  it("maps project permissions to minimum roles", () => {
    expect(canInProject("member", "project.read")).toBe(true);
    expect(canInProject("member", "task.write")).toBe(false);
    expect(canInProject("developer", "task.write")).toBe(true);
    expect(canInProject("maintainer", "members.manage")).toBe(false);
    expect(canInProject("admin", "members.manage")).toBe(true);
    expect(canInProject("maintainer", "project.archive")).toBe(false);
  });

  it("gates project creation by organization role", () => {
    expect(canInOrg("member", "project.create")).toBe(false);
    expect(canInOrg("developer", "project.create")).toBe(true);
  });

  it("prevents granting above your own role and minting owners", () => {
    expect(canGrant("admin", "maintainer")).toBe(true);
    expect(canGrant("admin", "admin")).toBe(true);
    expect(canGrant("admin", "owner")).toBe(false);
    expect(canGrant("maintainer", "admin")).toBe(false);
    expect(canGrant("owner", "owner")).toBe(true);
  });

  it("validates role strings", () => {
    expect(isRole("admin")).toBe(true);
    expect(isRole("superuser")).toBe(false);
  });
});
