/**
 * Tests for the free plagiarism-check endpoint. The similarity service is
 * mocked so these run offline. The route handler is called directly,
 * skipping the rate limiter.
 */
import { Request, Response } from "express";

const mockCheck = jest.fn();

jest.mock("../src/services/similarityCheck", () => ({
  checkSimilarity: (...args: unknown[]) => mockCheck(...args),
}));

jest.mock("../src/monitoring/logger", () => ({
  __esModule: true,
  default: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import router from "../src/api/free/plagiarism-check";

type Handler = (req: Request, res: Response) => Promise<unknown>;

function getRouteHandler(): Handler {
  const layers = (router as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: Handler }> } }> }).stack;
  for (const layer of layers) {
    if (layer.route && layer.route.path === "/plagiarism-check") {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  throw new Error("Route not found");
}

function mockResponse(): Response {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
}

function call(body: unknown) {
  const res = mockResponse();
  return getRouteHandler()({ body } as Request, res).then(() => ({
    res,
    json: (res.json as jest.Mock).mock.calls[0][0],
  }));
}

const REPORT = {
  totalWords: 9,
  matchedWords: 0,
  similarityPercent: 0,
  sentencesTotal: 0,
  sentencesChecked: 0,
  referencesExcluded: false,
  matches: [],
  sources: [],
  searched: [],
};

describe("POST /api/free/plagiarism-check", () => {
  beforeEach(() => jest.clearAllMocks());

  it("returns the report for text", async () => {
    mockCheck.mockResolvedValue(REPORT);
    const { json } = await call({ text: "This is some sample text to check for plagiarism." });
    expect(json.success).toBe(true);
    expect(json.data.similarityPercent).toBe(0);
    expect(json.data.processingTime).toBeGreaterThanOrEqual(0);
  });

  it("accepts the legacy content field", async () => {
    mockCheck.mockResolvedValue(REPORT);
    await call({ content: "Hello world this is a test" });
    expect(mockCheck).toHaveBeenCalledWith("Hello world this is a test");
  });

  it("prefers text over content", async () => {
    mockCheck.mockResolvedValue(REPORT);
    await call({ text: "primary", content: "fallback" });
    expect(mockCheck).toHaveBeenCalledWith("primary");
  });

  it.each([[{}], [{ text: "   " }], [{ text: 12345 }]])("rejects %j with 400", async (body) => {
    const { res, json } = await call(body);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(json.success).toBe(false);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it("rejects more than 5000 words", async () => {
    const { res, json } = await call({ text: Array(5001).fill("word").join(" ") });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(json.error).toMatch(/5000 words/);
  });

  it("returns 500 with a generic message when the service throws", async () => {
    mockCheck.mockRejectedValue(new Error("boom"));
    const { res, json } = await call({ text: "Some text" });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(json.success).toBe(false);
    expect(json.error).not.toMatch(/boom/);
  });
});
