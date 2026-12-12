/**
 * Deliver a compiled export to Zotero as a document plus the file itself.
 * The library item is the paper, not a bibliography stub.
 */
import { prisma } from "../../lib/prisma";
import { ZoteroService } from "../../services/zoteroService";
import type {
  DestinationAdapter,
  DestinationPushContext,
  DestinationResult,
} from "./types";

export class ZoteroDestinationAdapter implements DestinationAdapter {
  readonly destination = "zotero" as const;

  async push(ctx: DestinationPushContext): Promise<DestinationResult> {
    const user = await prisma.user.findUnique({
      where: { id: ctx.userId },
      select: { zotero_api_key: true, zotero_user_id: true },
    });
    if (!user?.zotero_api_key || !user.zotero_user_id) {
      return {
        destination: "zotero",
        ok: false,
        message: "Zotero account is not linked",
      };
    }
    const buffer = await ctx.getBytes();
    const uploaded = await ZoteroService.uploadCompiledFile(
      user.zotero_user_id,
      user.zotero_api_key,
      {
        fileName: ctx.fileName,
        mimeType: ctx.mimeType,
        buffer,
        title: ctx.title || ctx.fileName,
        author: ctx.author,
      },
    );
    return {
      destination: "zotero",
      ok: true,
      remoteUrl: `https://www.zotero.org/users/${user.zotero_user_id}/items/${uploaded.parentKey}`,
      message: "Compiled file uploaded to Zotero",
    };
  }
}
