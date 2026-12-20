jest.mock("../supabaseStorageService", () => ({
  SupabaseStorageService: {
    createSignedUrl: jest.fn(async (path: string) => {
      if (path.includes("broken")) throw new Error("gone");
      return `https://signed.example/${path}`;
    }),
  },
}));
jest.mock("../../monitoring/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { signAttachmentUrls, validateAttachmentRefs } from "../feedbackAttachments";

describe("validateAttachmentRefs", () => {
  const own = "feedback-storage:user-1/1_shot.png";

  it("accepts nothing, or the user's own uploads", () => {
    expect(validateAttachmentRefs(undefined, "user-1")).toEqual([]);
    expect(validateAttachmentRefs([], null)).toEqual([]);
    expect(validateAttachmentRefs([own], "user-1")).toEqual([own]);
  });

  it("rejects other people's uploads, plain links and path tricks", () => {
    expect(validateAttachmentRefs([own], "user-2")).toBeNull();
    expect(validateAttachmentRefs(["https://evil.example/x.png"], "user-1")).toBeNull();
    expect(validateAttachmentRefs(["feedback-storage:user-1/../user-2/a.png"], "user-1")).toBeNull();
    expect(validateAttachmentRefs([own], null)).toBeNull();
  });

  it("limits how many can be attached", () => {
    expect(validateAttachmentRefs(Array(5).fill(own), "user-1")).toBeNull();
    expect(validateAttachmentRefs("not-a-list", "user-1")).toBeNull();
  });
});

describe("signAttachmentUrls", () => {
  it("signs references and quietly drops ones it cannot sign", async () => {
    const urls = await signAttachmentUrls([
      "feedback-storage:u/a.png",
      "feedback-storage:u/broken.png",
      "https://old.example/legacy.png",
    ]);
    expect(urls).toEqual(["https://signed.example/u/a.png"]);
  });
});
