import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { forTenant } from "./db";
import {
  type Env,
  isTenantAdmin,
  resolveTenantContext,
  type TenantEnvelope,
} from "./tenant";

export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_WORKFLOW_NAME = "learn-mcp-step-13-sales-report";

export type SalesReportParams = {
  envelope: TenantEnvelope;
  runId: string;
  year: number;
};

export type ReportApprovalEvent = {
  approverUserId: string;
  orgId: string;
  approved: boolean;
  note?: string;
};

export type SalesReportSummary = {
  year: number;
  totalOrders: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; revenue: number }>;
  topProducts: Array<{ product: string; unitsSold: number; revenue: number }>;
  topCustomers: Array<{ customer: string; orders: number; revenue: number }>;
};

export type PublishAuthorityResult =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Authority at run time: right before publishing, re-check in live D1 that
 * BOTH the run's starter is still a member AND the approver is still an admin/owner.
 */
export async function verifyPublishAuthority(
  env: Env,
  orgId: string,
  starterUserId: string,
  approverUserId: string
): Promise<PublishAuthorityResult> {
  const starter = await resolveTenantContext({ env, userId: starterUserId, orgId });
  if (!starter) {
    return {
      allowed: false,
      reason: "The user who started this report is no longer an active member of the company.",
    };
  }

  const approver = await resolveTenantContext({ env, userId: approverUserId, orgId });
  if (!approver || !isTenantAdmin(approver)) {
    return {
      allowed: false,
      reason: approver
        ? `Approver role "${approver.role}" is no longer an admin or owner; report was not published.`
        : "Approver is no longer an active member of the company; report was not published.",
    };
  }

  return { allowed: true };
}

/**
 * Durable multi-step sales report Workflow.
 * Every step uses a fixed name and idempotent writes so retries and redeploys resume safely.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  override async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep) {
    const { envelope, runId, year } = event.payload;
    if (!envelope?.orgId || !envelope?.userId || !runId) {
      throw new Error("Malformed SalesReportParams: missing tenant envelope or runId.");
    }

    // Step 1: Verify the starter is still an active member of the company.
    const starterRole = await step.do("verify-starter-membership", async () => {
      const ctx = await resolveTenantContext({
        env: this.env,
        userId: envelope.userId,
        orgId: envelope.orgId,
        requestId: envelope.requestId,
      });
      if (!ctx) {
        return { active: false as const, role: "" };
      }
      return { active: true as const, role: ctx.role };
    });

    const tenantCtx = {
      orgId: envelope.orgId,
      userId: envelope.userId,
      role: starterRole.role || "refused",
      tier: "shared" as const,
      databaseBinding: "HYPERDRIVE" as const,
      requestId: envelope.requestId,
    };

    if (!starterRole.active) {
      await step.do("mark-refused-inactive-starter", async () => {
        await forTenant(this.env, tenantCtx, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'verify-starter-membership',
                 error_reason = 'Starter is no longer an active member of this company.',
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [envelope.orgId, runId]
          );
        });
      });
      return { runId, status: "refused" };
    }

    // Step 2: Read orders in pages and compute monthly/product/customer summaries.
    // Returns only the compact summary (never raw order rows) to respect Workflow step size limits.
    const summary = await step.do(
      "load-and-summarize-sales",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" } },
      async (): Promise<SalesReportSummary> => {
        return forTenant(this.env, tenantCtx, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET current_step = 'load-and-summarize-sales', updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [envelope.orgId, runId]
          );

          const startDate = `${year}-01-01`;
          const endDate = `${year}-12-31`;

          const totalsRes = await client.query<{
            total_orders: number;
            total_revenue: number;
          }>(
            `SELECT COUNT(*)::int AS total_orders,
                    COALESCE(SUM(total_amount), 0)::float8 AS total_revenue
             FROM orders
             WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date`,
            [envelope.orgId, startDate, endDate]
          );

          const monthRes = await client.query<{
            month: string;
            orders: number;
            revenue: number;
          }>(
            `SELECT to_char(order_date, 'YYYY-MM') AS month,
                    COUNT(*)::int AS orders,
                    SUM(total_amount)::float8 AS revenue
             FROM orders
             WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date
             GROUP BY to_char(order_date, 'YYYY-MM')
             ORDER BY month ASC`,
            [envelope.orgId, startDate, endDate]
          );

          const prodRes = await client.query<{
            product: string;
            units_sold: number;
            revenue: number;
          }>(
            `SELECT p.name AS product,
                    SUM(oi.quantity)::int AS units_sold,
                    SUM(oi.total_price)::float8 AS revenue
             FROM order_items oi
             JOIN orders o ON o.org_id = oi.org_id AND o.id = oi.order_id
             JOIN products p ON p.org_id = oi.org_id AND p.id = oi.product_id
             WHERE oi.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
             GROUP BY p.id, p.name
             ORDER BY revenue DESC
             LIMIT 10`,
            [envelope.orgId, startDate, endDate]
          );

          const custRes = await client.query<{
            customer: string;
            orders: number;
            revenue: number;
          }>(
            `SELECT c.name AS customer,
                    COUNT(DISTINCT o.id)::int AS orders,
                    SUM(o.total_amount)::float8 AS revenue
             FROM orders o
             JOIN customers c ON c.org_id = o.org_id AND c.id = o.customer_id
             WHERE o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date
             GROUP BY c.id, c.name
             ORDER BY revenue DESC
             LIMIT 10`,
            [envelope.orgId, startDate, endDate]
          );

          const totals = totalsRes.rows[0] ?? { total_orders: 0, total_revenue: 0 };
          return {
            year,
            totalOrders: Number(totals.total_orders),
            totalRevenue: Number(totals.total_revenue),
            byMonth: monthRes.rows.map((r) => ({
              month: r.month,
              orders: Number(r.orders),
              revenue: Number(r.revenue),
            })),
            topProducts: prodRes.rows.map((r) => ({
              product: r.product,
              unitsSold: Number(r.units_sold),
              revenue: Number(r.revenue),
            })),
            topCustomers: custRes.rows.map((r) => ({
              customer: r.customer,
              orders: Number(r.orders),
              revenue: Number(r.revenue),
            })),
          };
        });
      }
    );

    // Step 3: Save draft report idempotently (upsert keyed by org_id, run_id).
    await step.do("save-draft-report", async () => {
      await forTenant(this.env, tenantCtx, async (client) => {
        await client.query(
          `INSERT INTO sales_reports
             (org_id, run_id, started_by, report_year, status, current_step, total_orders, total_revenue, summary_json, updated_at)
           VALUES ($1, $2, $3, $4, 'awaiting_approval', 'wait-for-manager-approval', $5, $6, $7::jsonb, now())
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             status = 'awaiting_approval',
             current_step = 'wait-for-manager-approval',
             total_orders = EXCLUDED.total_orders,
             total_revenue = EXCLUDED.total_revenue,
             summary_json = EXCLUDED.summary_json,
             updated_at = now()`,
          [
            envelope.orgId,
            runId,
            envelope.userId,
            year,
            summary.totalOrders,
            summary.totalRevenue,
            JSON.stringify(summary),
          ]
        );
      });
    });

    // Step 4: Pause durably (zero CPU) until an admin sends an approval event.
    const approval = await step.waitForEvent<ReportApprovalEvent>(
      "wait-for-manager-approval",
      {
        type: REPORT_APPROVAL_EVENT_TYPE,
        timeout: "24 hours",
      }
    );

    // Step 5: Re-check BOTH starter membership AND approver admin role right before publishing.
    const publishOutcome = await step.do("publish-approved-report", async () => {
      if (!approval.payload.approved || approval.payload.orgId !== envelope.orgId) {
        const reason = "Report approval was rejected or organization did not match.";
        await forTenant(this.env, tenantCtx, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'publish-approved-report',
                 error_reason = $3,
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [envelope.orgId, runId, reason]
          );
        });
        return { status: "refused" as const, reason };
      }

      const authCheck = await verifyPublishAuthority(
        this.env,
        envelope.orgId,
        envelope.userId,
        approval.payload.approverUserId
      );

      if (!authCheck.allowed) {
        await forTenant(this.env, tenantCtx, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'publish-approved-report',
                 error_reason = $3,
                 updated_at = now()
             WHERE org_id = $1 AND run_id = $2`,
            [envelope.orgId, runId, authCheck.reason]
          );
        });
        return { status: "refused" as const, reason: authCheck.reason };
      }

      await forTenant(this.env, tenantCtx, async (client) => {
        await client.query(
          `UPDATE sales_reports
           SET status = 'published',
               current_step = 'done',
               approved_by = $3,
               approved_at = COALESCE(approved_at, now()),
               published_at = COALESCE(published_at, now()),
               error_reason = NULL,
               updated_at = now()
           WHERE org_id = $1 AND run_id = $2`,
          [envelope.orgId, runId, approval.payload.approverUserId]
        );
      });
      return { status: "published" as const };
    });

    return { runId, ...publishOutcome };
  }
}
