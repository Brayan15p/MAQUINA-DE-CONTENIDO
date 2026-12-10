/** Local console: serves public/ and /api/state from CONSOLE_DATABASE_URL (or DATABASE_URL). */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import handler from "../api/state.js";

process.env.CONSOLE_DATABASE_URL ??= process.env.DATABASE_URL;
process.env.CONSOLE_ALLOW_OPEN ??= process.env.CONSOLE_ACCESS_KEY ? "0" : "1"; // local only
const port = Number(process.env.PORT ?? 3000);
createServer(async (req, res) => {
  if (req.url?.startsWith("/api/state")) return handler(req, res);
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(await readFile(new URL("../public/index.html", import.meta.url)));
}).listen(port, () => console.log(`console on http://localhost:${port}`));
