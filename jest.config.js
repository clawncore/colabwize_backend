/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/src", "<rootDir>/test"],
  testMatch: ["**/*.test.ts", "**/*.spec.ts"],
  // Live database probes are opt-in and must never run in the offline suite.
  testPathIgnorePatterns: ["/node_modules/", "/__integration__/"],
  transform: {
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        // Jest executes CommonJS; NodeNext otherwise leaves dynamic import()
        // untransformed and requires a separate VM ESM runtime in tests.
        tsconfig: {
          ...require("./tsconfig.json").compilerOptions,
          module: "CommonJS",
          moduleResolution: "Node",
          isolatedModules: true,
        },
        diagnostics: false,
      },
    ],
  },
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  setupFilesAfterEnv: [],
  globalTeardown: null,
};
