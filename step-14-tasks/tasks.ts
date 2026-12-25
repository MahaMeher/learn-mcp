import { forTenant } from "./db";
import { REPORT_APPROVAL_EVENT_TYPE } from "./report-workflow";
import {
  type Env,
  isTenantAdmin,
  resolveTenantContext,
  type TenantContext,
} from "./tenant";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type McpTaskRecord = {
  taskId: string;
  status: McpTaskStatus;
  progress: number;
  currentStep: string;
  reportYear: number;
  rangeMonths: number;
  totalOrders: number;
  totalRevenue: number;
  statusMessage: string;
  inputPrompt?: string;
  result?: Record<string, unknown> | null;
  errorReason?: string | null;
};

export function mapReportStatusToTaskStatus(status: string): McpTaskStatus {
  switch (status) {
    case "published":
      return "completed";
    case "input_required":
      return "input_required";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "refused":
      return "failed";
    case "running":
    case "awaiting_approval":
    default:
      return "working";
  }
}

export function progressForStep(stepName: string, status: string): number {
  if (status === "published") return 100;
  if (status === "cancelled" || status === "failed" || status === "refused") return 100;
  switch (stepName) {
    case "queued":
      return 5;
    case "verify-starter-membership":
      return 15;
    case "wait-for-large-report-confirm":
      return 25;
    case "load-and-summarize-sales":
      return 55;
    case "wait-for-manager-approval":
      return 80;
    case "publish-approved-report":
      return 95;
    case "done":
      return 100;
    default:
      return 20;
  }
}

/**
 * Checks whether a caller may mutate (cancel / respond to input_required) a task.
 * Requires same company AND either the task owner OR an admin/owner role.
 */
export function canManageTask(
  ctx: Pick<TenantContext, "userId" | "role">,
  startedBy: string
): boolean {
  return ctx.userId === startedBy || isTenantAdmin(ctx);
}

/**
 * Re-checks live D1 membership when a tasks/update answer arrives.
 * A user who was removed while the task waited in input_required loses access and
 * causes the task to be cancelled with a clear reason.
 */
export async function verifyTaskUpdateAuthority(
  env: Env,
  orgId: string,
  starterUserId: string,
  respondingUserId: string
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const starter = await resolveTenantContext({ env, userId: starterUserId, orgId });
  if (!starter) {
    return {
      allowed: false,
      reason: "The user who started this task is no longer a member of the company; task cancelled.",
    };
  }
  const responder = await resolveTenantContext({ env, userId: respondingUserId, orgId });
  if (!responder) {
    return {
      allowed: false,
      reason: "Caller is no longer an active member of this company; task cancelled.",
    };
  }
  if (respondingUserId !== starterUserId && !isTenantAdmin(responder)) {
    return {
      allowed: false,
      reason: "Only the task starter or a company admin may answer input_required for this task.",
    };
  }
  return { allowed: true };
}

export async function getTaskRecord(
  env: Env,
  ctx: TenantContext,
  taskId: string
): Promise<McpTaskRecord | null> {
  const row = await forTenant(env, ctx, async (client) => {
    const res = await client.query<{
      run_id: string;
      started_by: string;
      report_year: number;
      range_months: number;
      status: string;
      current_step: string;
      progress_pct: number;
      total_orders: number;
      total_revenue: number;
      input_prompt: string | null;
      summary_json: Record<string, unknown> | null;
      error_reason: string | null;
    }>(
      `SELECT run_id, started_by, report_year, range_months, status, current_step,
              progress_pct, total_orders, total_revenue::float8 AS total_revenue,
              input_prompt, summary_json, error_reason
       FROM sales_reports
       WHERE org_id = $1 AND run_id = $2
       LIMIT 1`,
      [ctx.orgId, taskId]
    );
    return res.rows[0] ?? null;
  });

  if (!row) return null;
  const taskStatus = mapReportStatusToTaskStatus(row.status);
  const progress = Math.max(
    Number(row.progress_pct ?? 0),
    progressForStep(row.current_step, row.status)
  );

  let statusMessage = `Report ${row.run_id} is ${row.status} (step: ${row.current_step}).`;
  if (taskStatus === "input_required" && row.input_prompt) {
    statusMessage = row.input_prompt;
  } else if (taskStatus === "completed") {
    statusMessage = `Report ${row.run_id} completed (${row.total_orders} orders, revenue ${row.total_revenue}).`;
  } else if (taskStatus === "cancelled") {
    statusMessage = row.error_reason || `Task ${row.run_id} was cancelled.`;
  } else if (taskStatus === "failed") {
    statusMessage = row.error_reason || `Task ${row.run_id} failed.`;
  }

  return {
    taskId: row.run_id,
    status: taskStatus,
    progress,
    currentStep: row.current_step,
    reportYear: Number(row.report_year),
    rangeMonths: Number(row.range_months ?? 12),
    totalOrders: Number(row.total_orders),
    totalRevenue: Number(row.total_revenue),
    statusMessage,
    ...(row.input_prompt ? { inputPrompt: row.input_prompt } : {}),
    ...(taskStatus === "completed" ? { result: row.summary_json } : {}),
    ...(row.error_reason ? { errorReason: row.error_reason } : {}),
  };
}

/**
 * Cancels a task by terminating its underlying Cloudflare Workflow run (if present)
 * and marking the Neon record cancelled. Returns identical "Task not found." for
 * missing or foreign-company tasks.
 */
export async function cancelTask(
  env: Env,
  ctx: TenantContext,
  taskId: string,
  reason = "Cancelled by user."
): Promise<{ ok: true; task: McpTaskRecord } | { ok: false; error: string }> {
  const row = await forTenant(env, ctx, async (client) => {
    const res = await client.query<{ run_id: string; started_by: string; status: string }>(
      `SELECT run_id, started_by, status FROM sales_reports WHERE org_id = $1 AND run_id = $2 LIMIT 1`,
      [ctx.orgId, taskId]
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return { ok: false, error: "Task not found." };
  }
  if (!canManageTask(ctx, row.started_by)) {
    return { ok: false, error: "403 Forbidden: only the task owner or an admin may cancel this task." };
  }

  if (env.SALES_REPORT_WORKFLOW) {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await instance.terminate();
    } catch (err) {
      console.warn(
        "Workflow terminate warning:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  await forTenant(env, ctx, async (client) => {
    await client.query(
      `UPDATE sales_reports
       SET status = 'cancelled',
           current_step = 'cancelled',
           progress_pct = 100,
           error_reason = $3,
           updated_at = now()
       WHERE org_id = $1 AND run_id = $2`,
      [ctx.orgId, taskId, reason]
    );
  });

  const task = await getTaskRecord(env, ctx, taskId);
  return { ok: true, task: task! };
}

/**
 * Answers an input_required prompt for a waiting task (tasks/update).
 * Re-checks live D1 membership and cancels the task if the user was removed while waiting.
 */
export async function updateTaskInput(
  env: Env,
  ctx: TenantContext,
  taskId: string,
  confirmed: boolean
): Promise<{ ok: true; task: McpTaskRecord } | { ok: false; error: string }> {
  const row = await forTenant(env, ctx, async (client) => {
    const res = await client.query<{ run_id: string; started_by: string; status: string }>(
      `SELECT run_id, started_by, status FROM sales_reports WHERE org_id = $1 AND run_id = $2 LIMIT 1`,
      [ctx.orgId, taskId]
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return { ok: false, error: "Task not found." };
  }

  const check = await verifyTaskUpdateAuthority(env, ctx.orgId, row.started_by, ctx.userId);
  if (!check.allowed) {
    await cancelTask(env, ctx, taskId, check.reason);
    return { ok: false, error: check.reason };
  }

  if (!confirmed) {
    return cancelTask(env, ctx, taskId, "User declined confirmation for large report task.");
  }

  if (env.SALES_REPORT_WORKFLOW) {
    const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
    await instance.sendEvent({
      type: REPORT_APPROVAL_EVENT_TYPE,
      payload: {
        approverUserId: ctx.userId,
        orgId: ctx.orgId,
        approved: true,
        note: "Confirmed via tasks/update.",
      },
    });
  }

  await forTenant(env, ctx, async (client) => {
    await client.query(
      `UPDATE sales_reports
       SET status = 'running',
           current_step = 'load-and-summarize-sales',
           progress_pct = 55,
           input_prompt = NULL,
           updated_at = now()
       WHERE org_id = $1 AND run_id = $2`,
      [ctx.orgId, taskId]
    );
  });

  const task = await getTaskRecord(env, ctx, taskId);
  return { ok: true, task: task! };
}
