import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// `cf dev` and `cf deploy` build the Worker with this plugin, which reads cloudflare.config.ts.
export default defineConfig({
  plugins: [cloudflare()],
});
