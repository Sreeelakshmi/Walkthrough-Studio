import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  // Declare your Neon services here
  preview: {
    realtime: {
      // Capacitor native WebViews use capacitor://localhost, which is not a valid
      // browser origin for this setting. Sealed queries are scoped and short-lived.
      allowedOrigins: ["*"],
    },
  },
  auth: true,
  aiGateway: true,
  functions: {
    hello: {
      name: "Walkthrough API",
      source: "./hello.ts",
      env: {
        NEON_REALTIME_SECRET: { value: process.env.NEON_REALTIME_SECRET, required: true },
      },
    },
  },
  buckets: {
    // "private" is the default; use "public_read" for anonymous reads
    uploads: { access: "private" },
  },
  // Branch policy: per-branch tuning
  branch: (branch) => {
    if (branch.isDefault) {
      // Default branch: no overrides, uses project defaults
      return {};
    }
    if (!branch.exists) {
      // New non-default branches: auto-expire
      // Run `neon checkout <name>` to create a new branch with these settings
      return { ttl: "7d" };
    }
    // Existing branch: no changes
    return {};
  },
});
