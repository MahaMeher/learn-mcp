import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import indexSource from "../../index.ts?raw";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import { verifyPublishAuthority } from "../../report-workflow";
import workflowSource from "../../report-workflow.ts?raw";

function splitSqlStatements(sql: string): string[] {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("--"));
}

beforeAll(async () => {
  for (const stmt of splitSqlStatements(migrationSql)) {
    await env.AUTH_DB.prepare(stmt).run();
  }
});

describe("step-13 Cloudflare Workflows", () => {
  it("exports GenerateSalesReportWorkflow and uses fixed step names with waitForEvent", () => {
    expect(indexSource).toContain("export { GenerateSalesReportWorkflow, UserState }");
    expect(indexSource).toContain("start_sales_report");
    expect(indexSource).toContain("get_report_status");
    expect(indexSource).toContain("approve_report");
    expect(workflowSource).toContain('step.do("verify-starter-membership"');
    expect(workflowSource).toContain('step.do(\n      "load-and-summarize-sales"');
    expect(workflowSource).toContain('step.do("save-draft-report"');
    expect(workflowSource).toContain('step.waitForEvent<ReportApprovalEvent>');
    expect(workflowSource).toContain('step.do("publish-approved-report"');
  });

  it("refuses publish when approver is demoted between approval and publish", async () => {
    const orgId = `org-wf-${crypto.randomUUID().slice(0, 6)}`;
    const starterId = `starter-${crypto.randomUUID().slice(0, 6)}`;
    const approverId = `approver-${crypto.randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();

    await env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`
    )
      .bind(orgId, "WF Co", orgId, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
    )
      .bind(starterId, "Starter", `${starterId}@example.com`, now, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
    )
      .bind(approverId, "Approver", `${approverId}@example.com`, now, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`
    )
      .bind(crypto.randomUUID(), orgId, starterId, now)
      .run();
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`
    )
      .bind(crypto.randomUUID(), orgId, approverId, now)
      .run();

    // Initially allowed when starter is member and approver is admin
    const beforeDemotion = await verifyPublishAuthority(env, orgId, starterId, approverId);
    expect(beforeDemotion.allowed).toBe(true);

    // Demote approver from admin -> member between approval and publish
    await env.AUTH_DB.prepare(
      `UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`
    )
      .bind(orgId, approverId)
      .run();

    const afterDemotion = await verifyPublishAuthority(env, orgId, starterId, approverId);
    expect(afterDemotion.allowed).toBe(false);
    if (!afterDemotion.allowed) {
      expect(afterDemotion.reason).toContain("no longer an admin");
    }

    // Remove starter completely -> also refused
    await env.AUTH_DB.prepare(
      `DELETE FROM member WHERE organizationId = ? AND userId = ?`
    )
      .bind(orgId, starterId)
      .run();
    await env.AUTH_DB.prepare(
      `UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?`
    )
      .bind(orgId, approverId)
      .run();

    const afterStarterRemoved = await verifyPublishAuthority(env, orgId, starterId, approverId);
    expect(afterStarterRemoved.allowed).toBe(false);
    if (!afterStarterRemoved.allowed) {
      expect(afterStarterRemoved.reason).toContain("no longer an active member");
    }
  });
});
