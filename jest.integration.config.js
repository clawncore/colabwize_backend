const base = require("./jest.config");

if (process.env.RUN_LIVE_INTEGRATION !== "1" || !process.env.DATABASE_URL) {
  throw new Error("Live integration tests require RUN_LIVE_INTEGRATION=1 and an isolated test DATABASE_URL.");
}

module.exports = {
  ...base,
  testMatch: ["**/__integration__/**/*.test.ts"],
  testPathIgnorePatterns: ["/node_modules/"],
};
