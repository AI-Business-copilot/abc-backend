/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Kiểm chứng cache + retry + fallback địa chỉ, hoàn toàn offline.
 * Chạy: npx ts-node --transpile-only _cache_proof.ts
 */
import http from "node:http";

import { requireSupabaseIdentity } from "./src/shared/auth/supabase-auth.middleware";

let hits = 0;
let dropNext = 0;

const server = http.createServer((req, res) => {
  hits += 1;
  if (dropNext > 0) {
    dropNext -= 1;
    req.socket.destroy(); // mô phỏng kết nối bị treo/rớt
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "user-1",
      email: "Demo@Example.com ",
      email_confirmed_at: "2026-01-01T00:00:00Z",
    }),
  );
});

function makeReq(authHeader: string | undefined) {
  return {
    identity: undefined as unknown,
    header: (name: string) => (name.toLowerCase() === "authorization" ? authHeader : undefined),
  } as any;
}

function callOnce(authHeader: string | undefined): Promise<{ error: any; req: any }> {
  return new Promise((resolve) => {
    const req = makeReq(authHeader);
    requireSupabaseIdentity(req, {} as any, (error?: unknown) => resolve({ error, req }));
  });
}

async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
  process.env.SUPABASE_ANON_KEY = "stub-anon-key";

  console.log("--- 1) 20 request, cung mot token ---");
  hits = 0;
  dropNext = 0;
  for (let i = 0; i < 20; i += 1) {
    const { error } = await callOnce("Bearer token-A");
    if (error) throw new Error("unexpected: " + error.message);
  }
  console.log(`   Supabase calls: ${hits} (truoc khi sua: 20)  -> giam ${100 - hits * 5}%`);

  console.log("\n--- 2) Rot 1 ket noi (mo phong mang chap chon) ---");
  hits = 0;
  dropNext = 1;
  const r2 = await callOnce("Bearer token-B");
  console.log(`   ${r2.error ? "FAIL " + r2.error.message : "OK (retry cuu duoc)"} | calls=${hits}`);

  console.log("\n--- 3) Rot ca 2 lan thu ---");
  hits = 0;
  dropNext = 5;
  const r3 = await callOnce("Bearer token-C");
  console.log(`   ${r3.error ? `FAIL status=${r3.error.statusCode}` : "OK"} | calls=${hits}`);

  console.log("\n--- 4) Token khac -> cache rieng ---");
  hits = 0;
  dropNext = 0;
  await callOnce("Bearer token-D");
  await callOnce("Bearer token-D");
  console.log(`   2 request: calls=${hits}`);

  console.log("\n--- 5) Khong token ---");
  const r5 = await callOnce(undefined);
  console.log(`   ${r5.error ? `status=${r5.error.statusCode} "${r5.error.message}"` : "OK"}`);

  console.log("\n--- 6) x-test-auth-id khi NODE_ENV=production ---");
  process.env.NODE_ENV = "production";
  const req6 = {
    identity: undefined as unknown,
    header: (n: string) => (n.toLowerCase() === "x-test-auth-id" ? "fake-user-id" : undefined),
  } as any;
  const r6: any = await new Promise((resolve) => {
    requireSupabaseIdentity(req6, {} as any, (error?: unknown) => resolve({ error }));
  });
  console.log(`   ${r6.error ? `bi chan: status=${r6.error.statusCode}` : "LO HONG: van cho qua"}`);

  server.close();
}

main().catch((e) => {
  console.error("FAILED:", e);
  server.close();
  process.exit(1);
});
