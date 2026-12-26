import { Worker } from "node:worker_threads";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { Document } from "@langchain/core/documents";

/**
 * pdf-parse bundles an old pdf.js that switches to "browser mode" whenever a global
 * `window` exists. The collaboration server defines one (happy-dom, for Tiptap), so
 * reading PDFs in the main process fails there. A worker thread has its own clean
 * globals, so it always reads PDFs the same way.
 */
const PDF_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const pdf = require(workerData.modulePath);
pdf(Buffer.from(workerData.data)).then(
  (result) => parentPort.postMessage({ text: result.text }),
  (error) => parentPort.postMessage({ error: String((error && error.message) || error) })
);
`;

const PDF_PARSE_TIMEOUT_MS = 90_000;

export class PdfService {
  /**
   * Extracts text from a PDF buffer.
   * @param buffer The PDF file buffer.
   * @returns The extracted text content.
   */
  static extractText(buffer: Buffer): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const worker = new Worker(PDF_WORKER_SOURCE, {
        eval: true,
        workerData: {
          modulePath: require.resolve("pdf-parse"),
          data: new Uint8Array(buffer),
        },
      });

      const finish = (error: Error | null, text?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker.terminate();
        if (error) {
          console.error("Error extracting text from PDF:", error);
          reject(new Error("Failed to parse PDF document"));
        } else {
          resolve(text ?? "");
        }
      };

      const timer = setTimeout(
        () => finish(new Error("PDF parsing timed out")),
        PDF_PARSE_TIMEOUT_MS,
      );
      worker.once("message", (message: { text?: string; error?: string }) =>
        message.error ? finish(new Error(message.error)) : finish(null, message.text),
      );
      worker.once("error", (error: unknown) =>
        finish(error instanceof Error ? error : new Error(String(error))),
      );
      worker.once("exit", (code) =>
        finish(new Error(`PDF worker stopped unexpectedly (code ${code})`)),
      );
    });
  }
  /**
   * Splits text into manageable chunks for embeddings.
   * @param text The full text content.
   * @param metadata Optional metadata to attach to each chunk.
   * @returns Array of Document objects.
   */
  static async chunkText(
    text: string,
    metadata: Record<string, any> = {},
  ): Promise<Document[]> {
    const splitter = new RecursiveCharacterTextSplitter({
      chunkSize: 1000,
      chunkOverlap: 200,
    });

    const docs = await splitter.createDocuments([text], [metadata]);
    return docs;
  }
}
