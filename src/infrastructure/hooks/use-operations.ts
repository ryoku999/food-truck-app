import { createContext, useContext, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "../storage/auth-storage";
import { authService } from "../services/auth.service";
import {
  createOperationsSocket,
  operationEvents,
  type OperationsState,
} from "../services/operations.service";

export const OperationsContext = createContext<OperationsState>("offline");
export const useOperationsState = () => useContext(OperationsContext);

export function useOperationsConnection(): OperationsState {
  const userId = useAuthStore((state) => state.user?.id);
  const client = useQueryClient();
  const [state, setState] = useState<OperationsState>("connecting");

  useEffect(() => {
    if (!userId) return;
    const socket = createOperationsSocket();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let recovery: ReturnType<typeof setTimeout> | undefined;
    const queued = new Map<string, string[]>();
    const queue = (...key: string[]) => {
      queued.set(key.join(":"), key);
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        for (const queryKey of queued.values())
          void client.invalidateQueries({ queryKey });
        queued.clear();
      }, 150);
    };
    const all = () => {
      queue("orders");
      queue("local", "map");
      queue("local", "dining");
      queue("print-jobs");
      queue("command-print-jobs");
      queue("cashier");
    };
    socket.on("operations.ready", () => {
      setState("online");
      all();
    });
    socket.on("connect_error", () => setState("offline"));
    socket.on("disconnect", (reason) => {
      setState("offline");
      if (reason !== "io server disconnect" || controller.signal.aborted)
        return;
      // Server disconnects do not auto-reconnect. Validate/refresh via REST first.
      recovery = setTimeout(() => {
        void authService
          .me(controller.signal)
          .then(() => {
            if (!controller.signal.aborted) socket.connect();
          })
          .catch(() => undefined);
      }, 15_000);
    });
    for (const event of operationEvents) {
      socket.on(event, (payload?: { data?: { orderId?: string | null } }) => {
        if (event === "print-job.status.changed") {
          queue("print-jobs");
          if (payload?.data?.orderId) {
            queue("command-print-jobs", payload.data.orderId);
          }
        } else if (event === "table.status.changed") {
          queue("local", "map");
        } else if (event === "table-map.changed") {
          queue("local", "map");
          queue("local", "dining");
        } else {
          queue("orders");
          queue("local", "map");
          if (event === "order.status.changed" || event === "order.sent")
            queue("cashier", "payments");
        }
      });
    }
    socket.connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(recovery);
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [client, userId]);

  return userId ? state : "offline";
}
