import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) {
            return "vendor-react";
          }
          if (id.includes("node_modules/viem/")) {
            return "vendor-viem";
          }
          if (
            id.includes("node_modules/@stellar/js-xdr") ||
            id.includes("node_modules/js-xdr") ||
            id.includes("@stellar/stellar-sdk/lib/esm/xdr/")
          ) {
            return "vendor-stellar-xdr";
          }
          if (id.includes("node_modules/@stellar/")) {
            return "vendor-stellar";
          }
          if (id.includes("node_modules/zod/")) {
            return "vendor-zod";
          }
        },
      },
    },
  },
});
