import type { ErrorRequestHandler } from "express";
import { Prisma } from "@prisma/client";
import multer from "multer";
import { isTransactionConflict } from "../infrastructure/database/transaction-conflict";

import { HttpError } from "./http-error";

export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  if (error instanceof HttpError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  if (isTransactionConflict(error)) {
    res.status(409).json({ error: "Dữ liệu đang được cập nhật đồng thời. Vui lòng thử lại." });
    return;
  }

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ error: "The image is larger than the 5 MB limit." });
      return;
    }
    if (error.code === "LIMIT_FILE_COUNT") {
      res.status(400).json({ error: "A scrap order can have at most 10 photos." });
      return;
    }
    res.status(400).json({ error: "The upload was not valid. Send up to 10 images in the 'files' field." });
    return;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === "P2022" || error.code === "P2021") {
      res.status(503).json({ error: "CSDL chưa đồng bộ với phiên bản ứng dụng. Cần hoàn tất cập nhật dữ liệu trước khi thực hiện thao tác này." });
      return;
    }
    if (error.code === "P2002") {
      res.status(409).json({ error: "A record with these details already exists." });
      return;
    }

    if (error.code === "P2025") {
      res.status(404).json({ error: "The requested record was not found." });
      return;
    }
  }

  console.error("Unhandled request error.", {
    method: req.method,
    path: req.path,
    error,
  });
  res.status(500).json({ error: "An unexpected server error occurred." });
};
