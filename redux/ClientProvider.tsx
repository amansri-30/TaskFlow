"use client";
import { useMemo } from "react";
import { Provider } from "react-redux";
import store from "./store";
import { persistStore } from "redux-persist";
import { PersistGate } from "redux-persist/integration/react";

export default function ClientProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  // Created once. Calling persistStore() in the render body minted a new
  // persistor on every render; only the first is ever registered with the
  // store, so each extra one never becomes "bootstrapped" and its PersistGate
  // sat on the 5s timeout fallback — blank screen on load under StrictMode's
  // double render, plus a stray timeout dispatching a spurious REHYDRATE.
  const persistor = useMemo(() => persistStore(store), []);
  return (
    <Provider store={store}>
      {/* PersistGate's default loading value is null, so the whole app was a
          blank rectangle until localStorage rehydration finished (forever when
          JavaScript was disabled). A visible, themed fallback keeps first paint
          honest without rendering stateful pages against a half-rehydrated
          store. */}
      <PersistGate
        persistor={persistor}
        loading={
          <div
            className="flex min-h-screen items-center justify-center text-sm text-gray-500"
            role="status"
            aria-live="polite"
          >
            Loading TaskFlow…
          </div>
        }
      >
        {children}
      </PersistGate>
    </Provider>
  );
}
