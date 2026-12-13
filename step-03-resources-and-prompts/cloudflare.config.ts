import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		// The day step 3 was created, in UTC.
		// No nodejs_compat flag is needed: Node.js compatibility is on by default from 2026-08-04.
		compatibilityDate: "2026-12-13",
		entrypoint: "src/index.ts",
		env: {
			// Step 3's own namespace (learn-mcp-step-03-notes), so no notes are shared with earlier steps.
			NOTES: bindings.kv({
				id: "9df6198811af4cc4a63874abf2f4befb",
			}),
		},
	},
});
