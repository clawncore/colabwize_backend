import { IncomingMessage, ServerResponse } from "http";
import { Duplex } from "stream";
import type { Express } from "express";

type Result = { status: number; body: any; text: string };

// Exercise the real Express middleware/router stack without listening on a port.
// Tests keep all provider/database dependencies mocked.
export default function requestApp(app: Express) {
  const make = (method: string, url: string) => {
    let data: unknown;
    const headers: Record<string, string> = {};
    let expected: number | undefined;
    let execution: Promise<Result> | undefined;
    const execute = () => execution ??= new Promise<Result>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = new Duplex({ read() {}, write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
      Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
      const req = new IncomingMessage(socket as any);
      req.method = method;
      req.url = url;
      const payload = data === undefined ? undefined : Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
      req.headers = { host: "localhost", ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}), ...headers };
      const res = new ServerResponse(req);
      res.assignSocket(socket as any);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error(`Request timed out: ${method} ${url}`)); }, 4000);
      res.on("finish", () => {
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString("utf8");
        const text = raw.slice(raw.indexOf("\r\n\r\n") + 4);
        try {
          const result = { status: res.statusCode, text, body: text ? JSON.parse(text) : {} };
          if (expected !== undefined && expected !== result.status) throw new Error(`Expected HTTP ${expected}, received ${result.status}: ${text}`);
          resolve(result);
        } catch (error) { reject(error); }
        finally { socket.destroy(); }
      });
      res.on("error", (error) => { clearTimeout(timer); reject(error); });
      app(req, res);
      if (payload) req.push(payload);
      // A real HTTP parser marks the request complete before emitting end.
      // Otherwise IncomingMessage destroys the socket before async handlers reply.
      req.complete = true;
      req.push(null);
      req.resume();
    });
    const builder = {
      send(value: unknown) { data = value; return builder; },
      set(name: string, value: string) { headers[name.toLowerCase()] = value; return builder; },
      expect(status: number) { expected = status; return builder; },
      then(resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) { return execute().then(resolve, reject); },
    };
    return builder;
  };
  return { get: (url: string) => make("GET", url), post: (url: string) => make("POST", url),
    put: (url: string) => make("PUT", url), patch: (url: string) => make("PATCH", url), delete: (url: string) => make("DELETE", url) };
}
