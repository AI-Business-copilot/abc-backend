import { Router, Request, Response } from "express";

import { requireBusinessScope } from "../shared/auth/business-scope.middleware";
import { requirePermission } from "../shared/auth/require-permission.middleware";
import { requireSupabaseIdentity } from "../shared/auth/supabase-auth.middleware";
import { HttpError } from "../shared/http/http-error";

const uploadRouter = Router();

/** Chi chap nhan anh san pham; dung luong toi da de tranh lam day bucket. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);

uploadRouter.use(requireSupabaseIdentity, requireBusinessScope, requirePermission("products.manage"));

uploadRouter.post("/", async (req: Request, res: Response) => {
  try {
    const { base64, filename, contentType } = req.body;
    if (!base64) {
      return res.status(400).json({ error: "Thiếu dữ liệu ảnh (base64)." });
    }

    const supabaseUrl = process.env.SUPABASE_URL || "https://vhivkicmqwjiypvbssbv.supabase.co";
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const bucket = process.env.SUPABASE_BUCKET ? process.env.SUPABASE_BUCKET.replace(/"/g, "") : "SEP";

    if (!serviceKey) {
      return res.status(500).json({ error: "Chưa cấu hình SUPABASE_SERVICE_ROLE_KEY trên server." });
    }

    // Tách header data:image/...;base64,
    const matches = String(base64).match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    const mime = String(contentType || (matches ? matches[1] : "")).toLowerCase().trim();
    if (!ALLOWED_IMAGE_TYPES.has(mime)) {
      throw new HttpError(400, "Chỉ chấp nhận tệp ảnh (JPG, PNG, WEBP, GIF, AVIF).");
    }
    const rawData = matches ? matches[2] : String(base64);
    const buffer = Buffer.from(rawData, "base64");
    if (buffer.length === 0) {
      throw new HttpError(400, "Tệp ảnh rỗng.");
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new HttpError(400, "Ảnh vượt quá dung lượng cho phép (tối đa 5 MB).");
    }

    const ext = mime.split("/")[1]?.replace("jpeg", "jpg") || "jpg";
    const cleanName = (filename || "image").replace(/[^a-zA-Z0-9.-]/g, "_");
    // Nhiet anh theo tung cua hang de khong dung du lieu cua cua hang khac.
    const businessId = String(res.locals.businessId || "");
    const filePath = `products/${businessId}/${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${cleanName}.${ext}`;

    const uploadRes = await fetch(`${supabaseUrl}/storage/v1/object/${bucket}/${filePath}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apiKey: serviceKey,
        "Content-Type": mime,
      },
      body: buffer,
    });

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      return res.status(uploadRes.status).json({
        error: `Không thể tải ảnh lên Supabase bucket ${bucket}: ${errText}`,
      });
    }

    const publicUrl = `${supabaseUrl}/storage/v1/object/public/${bucket}/${filePath}`;
    return res.json({ url: publicUrl, path: filePath });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    return res.status(500).json({ error: err?.message || "Lỗi upload ảnh." });
  }
});

export default uploadRouter;
