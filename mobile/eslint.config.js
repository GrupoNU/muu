const js = require("@eslint/js");
const { defineConfig } = require("eslint/config");
const reactHooks = require("eslint-plugin-react-hooks");
const tseslint = require("typescript-eslint");

/**
 * The type-checked rule sets of web/ and packages/core, with React's hooks.
 * Accessibility is held by the component tests, which ask for elements by the
 * role and the name a screen reader gets.
 */
const typed = (configs) => configs.map((config) => ({ ...config, files: ["**/*.{ts,tsx}"] }));

module.exports = defineConfig(
  { ignores: ["node_modules", "android", "ios", "dist", "**/build", "**/.gradle", "coverage", ".expo", "expo-env.d.ts"] },
  js.configs.recommended,
  ...typed(tseslint.configs.strictTypeChecked),
  ...typed(tseslint.configs.stylisticTypeChecked),
  {
    files: ["**/*.{js,mjs}"],
    languageOptions: {
      globals: { console: "readonly", module: "readonly", process: "readonly", require: "readonly", __dirname: "readonly" },
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: __dirname } },
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      // They are in Node, where the tests run, and not in the engine of the phone,
      // where the first screen that uses one closes the app.
      "no-restricted-properties": [
        "error",
        ...["ListFormat", "RelativeTimeFormat", "DisplayNames", "DurationFormat", "Segmenter"].map((property) => ({
          object: "Intl",
          property,
          message: "Hermes does not have it.",
        })),
      ],
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/consistent-type-definitions": "off",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      // An empty string is as good as nothing for a name or a subject.
      "@typescript-eslint/prefer-nullish-coalescing": ["error", { ignorePrimitives: { string: true } }],
    },
  },
  {
    files: ["**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
    },
  },
);
