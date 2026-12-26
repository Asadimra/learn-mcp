import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { authOptions } from "./src/auth-options.ts";

// Schema generation only. Runtime authentication always uses the AUTH_DB binding.
export const auth = betterAuth({
  ...authOptions("http://localhost:5173"),
  database: new DatabaseSync(":memory:"),
});
