import { NextResponse } from "next/server";
import sharp from "sharp";
import { uploadToCloudinary, isCloudinaryConfigured, compressBufferForCloudinary, CLOUDINARY_MAX_UPLOAD_BYTES } from "@/lib/cloudinary";
import { assertSupabaseUploadAllowed } from "@/lib/storageGuard";
import { formatTitleFromFilename } from "@/utils/formatTitle";

const WEB_NATIVE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
]);
const DIRECT_UPLOAD_MAX_BYTES = 9.5 * 1024 * 1024;

/**
 * Prepares an incoming image for Cloudinary:
 * - Web-native images under 9.5 MB pass through untouched so their embedded
 *   ICC color profile and full quality stay intact.
 * - Larger files or non-web formats (e.g. TIFF) are compressed via Sharp
 *   with `.keepIccProfile()` to preserve color accuracy.
 */
async function prepareBufferForUpload(file) {
  const bytes = await file.arrayBuffer();
  const inputBuffer = Buffer.from(bytes);

  const isWebNative =
    WEB_NATIVE_TYPES.has((file.type || "").toLowerCase()) ||
    /\.(jpe?g|png|webp|avif|gif)$/i.test(file.name || "");

  if (isWebNative && inputBuffer.length <= DIRECT_UPLOAD_MAX_BYTES) {
    const meta = await sharp(inputBuffer, { limitInputPixels: false, failOn: "none" })
      .metadata()
      .catch(() => ({}));
    return {
      buffer: inputBuffer,
      width: meta.width || 0,
      height: meta.height || 0,
    };
  }

  let { buffer, width, height } = await compressBufferForCloudinary(inputBuffer);
  if (buffer.length > CLOUDINARY_MAX_UPLOAD_BYTES) {
    throw new Error("Compressed image is still over Cloudinary's 10 MB limit. It was not saved to Supabase.");
  }

  return {
    buffer,
    width,
    height,
  };
}

async function processSingleFile(file) {
  const formattedTitle = formatTitleFromFilename(file.name);

  const { buffer, width, height } = await prepareBufferForUpload(file);

  const stored = {
    title: formattedTitle,
    originalName: file.name,
    width,
    height,
  };

  if (!isCloudinaryConfigured) {
    await assertSupabaseUploadAllowed(buffer.length);
  }

  try {
    const cRes = await uploadToCloudinary(buffer, "portfolio");
    return {
      success: true,
      src: cRes.secure_url,
      url: cRes.secure_url,
      ...stored,
      width: cRes.width || width,
      height: cRes.height || height,
      storage: "cloudinary",
    };
  } catch (cErr) {
    console.error("Cloudinary upload failed:", cErr.message);
    try {
      await assertSupabaseUploadAllowed(buffer.length);
    } catch (quotaErr) {
      const error = new Error(`${quotaErr.message} Cloudinary error: ${cErr.message}`);
      error.status = quotaErr.status || 507;
      throw error;
    }
  }
}

export async function POST(request) {
  try {
    const formData = await request.formData();
    const fileList = formData
      .getAll("files")
      .concat(formData.getAll("file"))
      .filter((f) => f && f.name);

    if (fileList.length === 0) {
      return NextResponse.json({ error: "No files provided for upload" }, { status: 400 });
    }

    // Process all files in parallel
    const uploadPromises = fileList.map((file) => processSingleFile(file));
    const rawResults = await Promise.all(uploadPromises);
    const results = rawResults.map((r) => ({
      ...r,
      url: r.url || r.src,
    }));

    if (fileList.length === 1) {
      const single = results[0];
      return NextResponse.json({
        ...single,
        url: single.url || single.src,
        files: results,
      });
    }

    return NextResponse.json({
      success: true,
      files: results,
    });
  } catch (error) {
    console.error("Upload error:", error);
    const isProd = process.env.NODE_ENV === "production";
    return NextResponse.json(
      {
        error: error.message || "Upload failed",
        ...(isProd ? {} : {
          details: error.details || {
            name: error.name,
            message: error.message,
            causeCode: error.cause?.code,
            causeMessage: error.cause?.message,
            causeName: error.cause?.name,
            stack: error.stack,
          },
        }),
      },
      { status: error.status || 500 }
    );
  }
}
