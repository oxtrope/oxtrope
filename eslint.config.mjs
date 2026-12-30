// ESLint for packages/.
import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default defineConfig(
  // `logs/` is gitignored: local task logs and probes, never linted.
  { ignores: ["**/dist/**", "**/native/**", "target/**", "docs/**", "logs/**", ".claude/worktrees/**"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
);
