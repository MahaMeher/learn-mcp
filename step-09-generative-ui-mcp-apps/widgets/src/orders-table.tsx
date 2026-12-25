import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

type OrderRow = {
  id: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  city: string;
  status: string;
  itemCount: number;
  totalAmount: number;
};

type ListOrdersPayload = {
  count: number;
  totalRevenueOnPage: number;
  nextCursor: string | null;
  orders: OrderRow[];
};

const STATUS_BADGE: Record<string, string> = {
  completed: "sr-badge sr-badge-completed",
  pending: "sr-badge sr-badge-pending",
  cancelled: "sr-badge sr-badge-cancelled",
};

function parsePayload(raw: unknown): ListOrdersPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { structuredContent?: unknown };
  const data = (candidate.structuredContent ?? raw) as Partial<ListOrdersPayload>;
  if (!Array.isArray(data.orders)) return null;
  return {
    count: typeof data.count === "number" ? data.count : data.orders.length,
    totalRevenueOnPage:
      typeof data.totalRevenueOnPage === "number" ? data.totalRevenueOnPage : 0,
    nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
    orders: data.orders,
  };
}

function OrdersTableApp() {
  const [app, setApp] = useState<App | null>(null);
  const [data, setData] = useState<ListOrdersPayload | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([undefined]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const client = new App({ name: "stockroom-orders-table", version: "1.0.0" });
    client.ontoolresult = (result) => {
      const parsed = parsePayload(result);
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

  async function loadPage(cursor: string | undefined, nextHistory: Array<string | undefined>) {
    if (!app) return;
    setLoading(true);
    setError(null);
    try {
      const args: Record<string, unknown> = { limit: 10 };
      if (cursor) args.cursor = cursor;
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: args,
      });
      const parsed = parsePayload(result);
      if (!parsed) {
        setError("Server returned an unexpected response for list_orders.");
        return;
      }
      setData(parsed);
      setCursorHistory(nextHistory);
    } catch {
      setError("Failed to load orders page. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="sr-card" aria-label="Orders table">
      <div className="sr-header">
        <div>
          <h1 className="sr-title">Sales Orders</h1>
          <p className="sr-subtitle">
            {data
              ? `Showing ${data.count} order(s) · Page revenue: ${data.totalRevenueOnPage.toLocaleString()}`
              : "Waiting for order data..."}
          </p>
        </div>
        <button
          type="button"
          className="sr-btn"
          disabled={!app || loading}
          onClick={() => loadPage(undefined, [undefined])}
        >
          Refresh
        </button>
      </div>

      {data && data.orders.length > 0 ? (
        <div className="sr-table-wrap">
          <table className="sr-table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col">Order ID</th>
                <th scope="col" className="sr-num">
                  Items
                </th>
                <th scope="col" className="sr-num">
                  Total
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {data.orders.map((order) => (
                <tr key={order.id}>
                  <td>{order.orderDate}</td>
                  <td>{order.customerName}</td>
                  <td>{order.city}</td>
                  <td className="sr-code">{order.id}</td>
                  <td className="sr-num">{order.itemCount}</td>
                  <td className="sr-num">{Number(order.totalAmount).toLocaleString()}</td>
                  <td>
                    <span className={STATUS_BADGE[order.status] ?? "sr-badge"}>
                      {order.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : data ? (
        <p className="sr-subtitle">No orders found for your company.</p>
      ) : null}

      {error && (
        <div role="alert" className="sr-alert sr-alert-err">
          {error}
        </div>
      )}

      <div className="sr-footer">
        <span className="sr-subtitle">Page {cursorHistory.length}</span>
        <div className="sr-tabs">
          <button
            type="button"
            className="sr-btn"
            disabled={!app || loading || cursorHistory.length <= 1}
            onClick={() => {
              const prevHistory = cursorHistory.slice(0, -1);
              void loadPage(prevHistory[prevHistory.length - 1], prevHistory);
            }}
          >
            Previous
          </button>
          <button
            type="button"
            className="sr-btn sr-btn-primary"
            disabled={!app || loading || !data?.nextCursor}
            onClick={() => {
              if (!data?.nextCursor) return;
              void loadPage(data.nextCursor, [...cursorHistory, data.nextCursor]);
            }}
          >
            Next page
          </button>
        </div>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTableApp />);
