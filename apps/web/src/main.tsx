import "./csp-zod-init";
import "../app/globals.css";
import "@/components/ui/ui.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { HostCapabilitiesProvider } from "@/lib/host-capabilities";
import { ProductBrandProvider } from "@/lib/product-brand";
import { applyDeskShell } from "@/lib/shell-motion";
import { applyTheme, getStoredTheme, resolveTheme } from "@/lib/theme";
import { App } from "./App";

try {
  applyTheme(resolveTheme(getStoredTheme()));
} catch {}

applyDeskShell(document.documentElement, false);

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing #root element");
}

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <ProductBrandProvider>
        <HostCapabilitiesProvider>
          <App />
        </HostCapabilitiesProvider>
      </ProductBrandProvider>
    </BrowserRouter>
  </StrictMode>,
);
