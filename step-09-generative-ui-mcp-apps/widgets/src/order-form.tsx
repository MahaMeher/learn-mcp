import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { FormEvent, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./theme.css";

type LineDraft = {
  productId: string;
  quantity: string;
};

type CreatedOrder = {
  id: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  status: string;
  totalAmount: number;
};

function parseCreatedOrder(raw: unknown): { order?: CreatedOrder; error?: string } {
  if (!raw || typeof raw !== "object") return { error: "Unexpected response." };
  const res = raw as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    structuredContent?: Partial<CreatedOrder>;
  };
  if (res.isError) {
    return { error: res.content?.[0]?.text ?? "Order creation failed." };
  }
  const sc = res.structuredContent;
  if (sc && typeof sc.id === "string") {
    return { order: sc as CreatedOrder };
  }
  return {};
}

function OrderFormApp() {
  const [app, setApp] = useState<App | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [items, setItems] = useState<LineDraft[]>([{ productId: "", quantity: "1" }]);
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<CreatedOrder | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const client = new App({ name: "stockroom-order-form", version: "1.0.0" });
    client.ontoolresult = (result) => {
      const parsed = parseCreatedOrder(result);
      if (parsed.order) {
        setCreated(parsed.order);
        setCustomerId(parsed.order.customerId);
        setError(null);
      } else if (parsed.error) {
        setError(parsed.error);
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

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!app) return;

    const cleanCustomerId = customerId.trim();
    if (!cleanCustomerId) {
      setError("Please enter a valid customerId.");
      return;
    }

    const parsedItems = items
      .map((item) => ({
        productId: item.productId.trim(),
        quantity: Number(item.quantity),
      }))
      .filter((i) => i.productId.length > 0);

    if (
      parsedItems.length === 0 ||
      parsedItems.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1)
    ) {
      setError("Add at least one productId with a positive integer quantity.");
      return;
    }

    setSubmitting(true);
    setError(null);
    setCreated(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId: cleanCustomerId,
          orderDate,
          items: parsedItems,
        },
      });
      const parsed = parseCreatedOrder(result);
      if (parsed.error) {
        setError(parsed.error);
      } else if (parsed.order) {
        setCreated(parsed.order);
      } else {
        setError("Order request finished without structured order details.");
      }
    } catch {
      setError("Failed to call create_order through the host.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="sr-card" aria-label="Create sales order form">
      <div className="sr-header">
        <div>
          <h1 className="sr-title">New Sales Order</h1>
          <p className="sr-subtitle">
            Submits directly to <span className="sr-code">create_order</span> via the chat host.
          </p>
        </div>
      </div>

      <form onSubmit={onSubmit}>
        <div className="sr-row">
          <div className="sr-field" style={{ flex: 2, minWidth: 180 }}>
            <label htmlFor="customerId">Customer ID</label>
            <input
              id="customerId"
              className="sr-input sr-code"
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              placeholder="Paste customerId from list_orders"
              required
            />
          </div>
          <div className="sr-field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="orderDate">Order Date</label>
            <input
              id="orderDate"
              type="date"
              className="sr-input"
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
              required
            />
          </div>
        </div>

        {items.map((item, idx) => (
          <div className="sr-row" key={idx} style={{ marginBottom: 8 }}>
            <div className="sr-field" style={{ flex: 3, minWidth: 180, marginBottom: 0 }}>
              <label htmlFor={`prod-${idx}`}>Product ID #{idx + 1}</label>
              <input
                id={`prod-${idx}`}
                className="sr-input sr-code"
                value={item.productId}
                onChange={(e) =>
                  setItems((prev) =>
                    prev.map((row, i) =>
                      i === idx ? { ...row, productId: e.target.value } : row
                    )
                  )
                }
                placeholder="Paste productId from get_order"
                required
              />
            </div>
            <div className="sr-field" style={{ width: 90, marginBottom: 0 }}>
              <label htmlFor={`qty-${idx}`}>Qty</label>
              <input
                id={`qty-${idx}`}
                type="number"
                min={1}
                step={1}
                className="sr-input sr-num"
                value={item.quantity}
                onChange={(e) =>
                  setItems((prev) =>
                    prev.map((row, i) =>
                      i === idx ? { ...row, quantity: e.target.value } : row
                    )
                  )
                }
                required
              />
            </div>
            {items.length > 1 && (
              <button
                type="button"
                className="sr-btn"
                onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
              >
                Remove
              </button>
            )}
          </div>
        ))}

        <div className="sr-footer">
          <button
            type="button"
            className="sr-btn"
            onClick={() => setItems((prev) => [...prev, { productId: "", quantity: "1" }])}
          >
            + Add item
          </button>
          <button
            type="submit"
            className="sr-btn sr-btn-primary"
            disabled={!app || submitting}
          >
            {submitting ? "Creating..." : "Create order"}
          </button>
        </div>
      </form>

      {created && (
        <div role="status" className="sr-alert sr-alert-ok">
          Created <span className="sr-code">{created.id}</span> for {created.customerName} on{" "}
          {created.orderDate} — Total: {Number(created.totalAmount).toLocaleString()} ({created.status})
        </div>
      )}

      {error && (
        <div role="alert" className="sr-alert sr-alert-err">
          {error}
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormApp />);
