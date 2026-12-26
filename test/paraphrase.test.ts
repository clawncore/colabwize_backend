/**
 * Tests for the free paraphrase endpoint. The paraphrase service is mocked and
 * the route handler is called directly, skipping the rate limiter.
 */
import { Request, Response } from "express";

const mockParaphrase = jest.fn();

jest.mock("../src/services/paraphrase", () => {
  const actual = jest.requireActual("../src/services/paraphrase");
  return { ...actual, paraphrase: (...args: unknown[]) => mockParaphrase(...args) };
});

jest.mock("../src/monitoring/logger", () => ({
  __esModule: true,
  default: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import router from "../src/api/free/paraphrase";
import { ParaphraseUnavailableError } from "../src/services/paraphrase";

type Handler = (req: Request, res: Response) => Promise<unknown>;

function getHandler(): Handler {
  const layers = (router as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: Handler }> } }> }).stack;
  const layer = layers.find((l) => l.route?.path === "/paraphrase");
  if (!layer?.route) throw new Error("Route not found");
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function call(body: unknown) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
  await getHandler()({ body } as Request, res);
  return { res, json: (res.json as jest.Mock).mock.calls[0][0] };
}

describe("POST /api/free/paraphrase", () => {
  beforeEach(() => jest.clearAllMocks());

  it("passes text, mode and cleaned locked words to the service", async () => {
    mockParaphrase.mockResolvedValue({ rewritten: "New text.", warnings: [] });
    const { json } = await call({ text: "Some text.", mode: "academic", freezeWords: [" DNA ", "DNA"] });
    expect(json.success).toBe(true);
    expect(json.data.rewritten).toBe("New text.");
    expect(mockParaphrase).toHaveBeenCalledWith({
      text: "Some text.",
      mode: "academic",
      language: "English (US)",
      lockedWords: ["DNA"],
    });
  });

  it("returns warnings from the service", async () => {
    mockParaphrase.mockResolvedValue({ rewritten: "x", warnings: [{ kind: "number", text: "12%" }] });
    const { json } = await call({ text: "Up 12%." });
    expect(json.data.warnings).toEqual([{ kind: "number", text: "12%" }]);
  });

  it.each([[{}], [{ text: "  " }], [{ text: 5 }], [{ text: "ok", mode: "wild" }], [{ text: "ok", language: "Klingon" }]])(
    "rejects %j with 400",
    async (body) => {
      const { res, json } = await call(body);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(json.success).toBe(false);
      expect(mockParaphrase).not.toHaveBeenCalled();
    },
  );

  it("rejects more than 1000 words", async () => {
    const { res, json } = await call({ text: Array(1001).fill("word").join(" ") });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(json.error).toMatch(/1000 words/);
  });

  it("returns 503 when the model is unavailable", async () => {
    mockParaphrase.mockRejectedValue(new ParaphraseUnavailableError());
    const { res } = await call({ text: "Some text." });
    expect(res.status).toHaveBeenCalledWith(503);
  });

  it("returns a generic 500 for unexpected errors", async () => {
    mockParaphrase.mockRejectedValue(new Error("secret internals"));
    const { res, json } = await call({ text: "Some text." });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(json.error).not.toMatch(/secret/);
  });
});
