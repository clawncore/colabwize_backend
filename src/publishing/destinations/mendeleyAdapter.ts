/**
 * Deliver a compiled export to Mendeley as a document plus the file itself.
 */
import { MendeleyService } from "../../services/mendeleyService";
import type {
  DestinationAdapter,
  DestinationPushContext,
  DestinationResult,
} from "./types";

function authorsFrom(author?: string) {
  return (author || "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => {
      const parts = name.split(/\s+/);
      return {
        first_name: parts[0] || "",
        last_name: parts.slice(1).join(" ") || parts[0] || "Author",
      };
    });
}

export class MendeleyDestinationAdapter implements DestinationAdapter {
  readonly destination = "mendeley" as const;

  async push(ctx: DestinationPushContext): Promise<DestinationResult> {
    const created = await MendeleyService.createDocument(ctx.userId, {
      type: "generic",
      title: ctx.title || ctx.fileName,
      authors: authorsFrom(ctx.author),
      year: new Date().getFullYear(),
    });
    const documentId = created?.id as string | undefined;
    if (!documentId) {
      return {
        destination: "mendeley",
        ok: false,
        message: "Mendeley did not return a document id",
      };
    }
    const buffer = await ctx.getBytes();
    await MendeleyService.uploadFile(
      ctx.userId,
      documentId,
      ctx.fileName,
      ctx.mimeType,
      buffer,
    );
    return {
      destination: "mendeley",
      ok: true,
      remoteUrl: `https://www.mendeley.com/library/`,
      message: "Compiled file uploaded to Mendeley",
    };
  }
}
