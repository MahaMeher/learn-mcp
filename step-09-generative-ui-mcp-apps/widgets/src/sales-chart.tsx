import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

type GroupBy = "month" | "product" | "customer";

type SummaryPayload = {
  groupBy: GroupBy;
  totalOrders: number;
  totalRevenue: number;
  groups: Array<Record<string, unknown>>;
};

function parseSummary(raw: unknown): SummaryPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { structuredContent?: unknown };
  const data = (candidate.structuredContent ?? raw) as Partial<SummaryPayload>;
  if (!Array.isArray(data.groups)) return null;
  const groupBy: GroupBy =
    data.groupBy === "product" || data.groupBy === "customer" ? data.groupBy : "month";
  return {
    groupBy,
    totalOrders: typeof data.totalOrders === "number" ? data.totalOrders : 0,
    totalRevenue: typeof data.totalRevenue === "number" ? data.totalRevenue : 0,
    groups: data.groups,
  };
}

function labelForRow(row: Record<string, unknown>, groupBy: GroupBy): string {
  const value = row[groupBy] ?? row.label ?? row.name ?? "Unknown";
  return String(value);
}

function valueForRow(row: Record<string, unknown>): number {
  const num = Number(row.revenue ?? row.total_amount ?? 0);
  return Number.isFinite(num) ? num : 0;
}

function SalesChartApp() {
  const [app, setApp] = useState<App | null>(null);
  const [data, setData] = useState<SummaryPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const client = new App({ name: "stockroom-sales-chart", version: "1.0.0" });
    client.ontoolresult = (result) => {
      const parsed = parseSummary(result);
      if (parsed) {
        setData(parsed);
        setError(null);
      }
    };
    client
      .connect()
      .then(() => setApp(client))
      .catch(() => setError("Could not connect widget to chat host."));
    return () => {
      void client.close?.();
    };
  }, []);

  async function switchGroup(groupBy: GroupBy) {
    if (!app) return;
    setLoading(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy, limit: 12 },
      });
      const parsed = parseSummary(result);
      if (!parsed) {
        setError("Server returned an unexpected summary response.");
        return;
      }
      setData(parsed);
    } catch {
      setError("Failed to refresh sales chart.");
    } finally {
      setLoading(false);
    }
  }

  const rows = data?.groups ?? [];
  const maxRevenue = Math.max(1, ...rows.map(valueForRow));

  return (
    <main className="sr-card" aria-label="Sales revenue chart">
      <div className="sr-header">
        <div>
          <h1 className="sr-title">Sales Summary</h1>
          <p className="sr-subtitle">
            {data
              ? `Grouped by ${data.groupBy} · ${data.totalOrders} order(s) · Total revenue: ${data.totalRevenue.toLocaleString()}`
              : "Waiting for sales summary..."}
          </p>
        </div>
        <div className="sr-tabs" role="tablist" aria-label="Group sales by">
          {(["month", "product", "customer"] as GroupBy[]).map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={data?.groupBy === mode}
              disabled={!app || loading}
              className={`sr-btn ${data?.groupBy === mode ? "sr-btn-primary" : ""}`}
              onClick={() => void switchGroup(mode)}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      {rows.length > 0 ? (
        <div role="img" aria-label={`Bar chart of sales revenue grouped by ${data?.groupBy}`}>
          {rows.map((row, idx) => {
            const label = labelForRow(row, data?.groupBy ?? "month");
            const val = valueForRow(row);
            const pct = Math.max(2, Math.round((val / maxRevenue) * 100));
            return (
              <div key={`${label}-${idx}`} style={{ marginBottom: 10 }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    fontSize: 13,
                    marginBottom: 3,
                  }}
                >
                  <span>{label}</span>
                  <span className="sr-num" style={{ fontWeight: 600 }}>
                    {val.toLocaleString()}
                  </span>
                </div>
                <div
                  style={{
                    width: "100%",
                    height: 12,
                    borderRadius: 6,
                    background: "var(--sr-surface)",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: "100%",
                      background: "var(--sr-accent)",
                      borderRadius: 6,
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : data ? (
        <p className="sr-subtitle">No sales data available for your company yet.</p>
      ) : null}

      {error && (
        <div role="alert" className="sr-alert sr-alert-err">
          {error}
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChartApp />);
