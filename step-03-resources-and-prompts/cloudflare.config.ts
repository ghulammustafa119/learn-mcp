import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		// Carried over from step 2 by `cf migrate`.
		// No nodejs_compat flag is needed: Node.js compatibility is on by default from 2026-08-04.
		compatibilityDate: "2026-12-04",
		entrypoint: "src/index.ts",
		env: {
			// Still step 2's namespace: replace it with step 3's own before any deploy.
			NOTES: bindings.kv({
				id: "5e2913147df24cd1b2c06f65e218e0db",
			}),
		},
	},
});
