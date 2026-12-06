import { formatTitleFromFilename } from "../utils/formatTitle";

export { formatTitleFromFilename };

const ICC_SIGNATURE = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]; // "ICC_PROFILE\0"

function isTiffFile(file) {
  const name = (file?.name || "").toLowerCase();
  return (
    name.endsWith(".tif") ||
    name.endsWith(".tiff") ||
    file?.type === "image/tiff" ||
    file?.type === "image/tif"
  );
}

function isWebNativeImage(file) {
  if (!file || isTiffFile(file)) return false;
  const type = (file.type || "").toLowerCase();
  if (
    type === "image/jpeg" ||
    type === "image/jpg" ||
    type === "image/png" ||
    type === "image/webp" ||
    type === "image/avif" ||
    type === "image/gif"
  ) {
    return true;
  }
  return /\.(jpe?g|png|webp|avif|gif)$/i.test(file.name || "");
}

function getColorManagedContext(canvas, preferWideGamut = true) {
  if (preferWideGamut) {
    try {
      const p3Ctx = canvas.getContext("2d", { colorSpace: "display-p3" });
      if (p3Ctx && p3Ctx.getContextAttributes?.().colorSpace === "display-p3") {
        return { ctx: p3Ctx, colorSpace: "display-p3" };
      }
    } catch {
      // Browser does not support display-p3 canvas; fall back to sRGB.
    }
  }
  return { ctx: canvas.getContext("2d"), colorSpace: "srgb" };
}

/**
 * Checks whether a JPEG Blob contains an embedded APP2 ICC_PROFILE segment.
 * Used to verify that encoding from a display-p3 canvas preserved the color tag;
 * if not, callers fall back to sRGB so pixels are never untagged P3.
 */
async function jpegHasIccProfile(blob) {
  if (!blob || blob.size < 20) return false;
  const headerSlice = blob.slice(0, Math.min(blob.size, 256 * 1024));
  const bytes = new Uint8Array(await headerSlice.arrayBuffer());
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;

  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2) break;
    if (marker === 0xe2 && segmentLength >= 14 && offset + 2 + ICC_SIGNATURE.length <= bytes.length) {
      let matches = true;
      for (let i = 0; i < ICC_SIGNATURE.length; i++) {
        if (bytes[offset + 2 + i] !== ICC_SIGNATURE[i]) {
          matches = false;
          break;
        }
      }
      if (matches) return true;
    }
    offset += segmentLength;
  }
  return false;
}

/**
 * Reads an image's natural dimensions in the browser without re-encoding it.
 */
function readImageDimensions(file) {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ width: img.naturalWidth || img.width || 0, height: img.naturalHeight || img.height || 0 });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ width: 0, height: 0 });
    };
    img.src = objectUrl;
  });
}

/**
 * Compresses an image in the browser using HTML5 Canvas.
 * - Scales down to maxDimension (default 4096px) maintaining aspect ratio
 * - Uses Display P3 canvas + JPEG when the browser embeds an ICC profile,
 *   falling back to color-managed sRGB so colors are never mismatched
 * - Returns { blob, width, height, uniqueFilename }
 */
export async function compressImageClient(file, maxDimension = 4096, quality = 0.92) {
  const isTiff = isTiffFile(file);

  // Dedicated decoder for .tif and .tiff files (which browsers cannot render natively)
  if (isTiff) {
    let srcCanvas = null;
    let canvas = null;
    try {
      const utifModule = await import("utif");
      const UTIF = utifModule.default || utifModule;
      const arrayBuffer = await file.arrayBuffer();
      const ifds = UTIF.decode(arrayBuffer);
      if (!ifds || ifds.length === 0) {
        throw new Error("Unable to parse TIFF structure");
      }
      UTIF.decodeImage(arrayBuffer, ifds[0]);
      const rgba = UTIF.toRGBA8(ifds[0]);
      const origWidth = ifds[0].width;
      const origHeight = ifds[0].height;

      srcCanvas = document.createElement("canvas");
      srcCanvas.width = origWidth;
      srcCanvas.height = origHeight;
      const sCtx = srcCanvas.getContext("2d");
      const clamped = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      const imgData = new ImageData(clamped, origWidth, origHeight);
      sCtx.putImageData(imgData, 0, 0);

      let width = origWidth;
      let height = origHeight;
      if (width > maxDimension || height > maxDimension) {
        if (width > height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }

      canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(srcCanvas, 0, 0, width, height);

      const baseName = file.name
        .toLowerCase()
        .replace(/\.[^/.]+$/, "")
        .replace(/[^a-z0-9]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const uniqueFilename = `${Date.now()}-${Math.random().toString(36).substring(2, 7)}-${baseName}.webp`;

      return await new Promise((resolve) => {
        canvas.toBlob(
          (blob) => {
            if (srcCanvas) { srcCanvas.width = 0; srcCanvas.height = 0; }
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            resolve({
              blob: blob || file,
              width,
              height,
              uniqueFilename,
            });
          },
          "image/webp",
          quality
        );
      });
    } catch (tiffErr) {
      if (srcCanvas) { srcCanvas.width = 0; srcCanvas.height = 0; }
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      console.error("TIFF decoding error:", tiffErr);
      throw new Error(`Failed to decode TIFF image: ${tiffErr.message || "Invalid TIFF format"}`);
    }
  }

  return new Promise((resolve, reject) => {
    const isStandardImage =
      file.type?.startsWith("image/") ||
      /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(file.name);

    // If it's not a recognized image format, pass through
    if (!isStandardImage) {
      const uniqueFilename = `${Date.now()}-${Math.random().toString(36).substring(2, 7)}-${file.name}`;
      return resolve({
        blob: file,
        width: 1600,
        height: 1200,
        uniqueFilename,
      });
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = async () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;

      // Calculate proportional dimensions
      if (width > maxDimension || height > maxDimension) {
        if (width > height) {
          height = Math.round((height * maxDimension) / width);
          width = maxDimension;
        } else {
          width = Math.round((width * maxDimension) / height);
          height = maxDimension;
        }
      }

      const baseName = file.name
        .toLowerCase()
        .replace(/\.[^/.]+$/, "")
        .replace(/[^a-z0-9]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const uniqueFilename = `${Date.now()}-${Math.random().toString(36).substring(2, 7)}-${baseName}.jpg`;

      const encodeCanvas = async (preferWideGamut) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const { ctx, colorSpace } = getColorManagedContext(canvas, preferWideGamut);
        ctx.drawImage(img, 0, 0, width, height);
        const blob = await canvasToBlob(canvas, "image/jpeg", quality);
        canvas.width = 0;
        canvas.height = 0;
        return { blob, colorSpace };
      };

      try {
        let { blob, colorSpace } = await encodeCanvas(true);
        // Only keep Display P3 output if the browser actually embedded the ICC profile;
        // otherwise re-encode in sRGB so the pixels match what browsers assume.
        if (blob && colorSpace === "display-p3" && !(await jpegHasIccProfile(blob))) {
          ({ blob } = await encodeCanvas(false));
        }
        if (!blob) {
          return resolve({
            blob: file,
            width: img.width,
            height: img.height,
            uniqueFilename: file.name,
          });
        }
        resolve({
          blob,
          width,
          height,
          uniqueFilename,
        });
      } catch (encodeErr) {
        reject(encodeErr);
      }
    };

    img.onerror = (err) => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`Failed to load image for compression: ${err?.message || "Invalid image"}`));
    };

    img.src = objectUrl;
  });
}

const HERO_TARGET_BYTES = 9 * 1024 * 1024;

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

/**
 * Every hero image is encoded to 9 MB. Quality and dimensions are adjusted
 * until the file lands on that size without going over it.
 */
export async function prepareHeroImage(file) {
  const name = file.name || "hero.jpg";

  // Keep any web-native image already under 9 MB completely untouched so its
  // embedded ICC color profile and original sharpness are preserved.
  if (isWebNativeImage(file) && file.size <= HERO_TARGET_BYTES) {
    return file;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Could not read this image. Use a standard RGB JPEG, PNG, or WebP."));
      image.src = objectUrl;
    });

    const longest = Math.max(img.width, img.height);
    const canvas = document.createElement("canvas");
    let useWideGamut = true;

    const encode = async (edge, quality) => {
      const scale = Math.min(1, edge / longest);
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));
      canvas.width = width;
      canvas.height = height;
      const { ctx, colorSpace } = getColorManagedContext(canvas, useWideGamut);
      ctx.drawImage(img, 0, 0, width, height);
      const blob = await canvasToBlob(canvas, "image/jpeg", quality);
      if (blob && colorSpace === "display-p3" && !(await jpegHasIccProfile(blob))) {
        useWideGamut = false;
        const { ctx: srgbCtx } = getColorManagedContext(canvas, false);
        srgbCtx.drawImage(img, 0, 0, width, height);
        return canvasToBlob(canvas, "image/jpeg", quality);
      }
      return blob;
    };

    let edge = Math.min(longest, 12000);
    let best = null;

    const keep = (blob) => {
      if (blob && blob.size <= HERO_TARGET_BYTES && (!best || blob.size > best.size)) {
        best = blob;
      }
    };

    while (edge >= 1200) {
      const smallest = await encode(edge, 0.4);
      if (smallest && smallest.size > HERO_TARGET_BYTES) {
        edge = Math.round(edge * 0.86);
        continue;
      }

      let low = 0.4;
      let high = 1.0;
      for (let i = 0; i < 12; i++) {
        const quality = (low + high) / 2;
        const blob = await encode(edge, quality);
        if (!blob || blob.size > HERO_TARGET_BYTES) {
          high = quality;
        } else {
          low = quality;
          keep(blob);
        }
      }
      break;
    }

    canvas.width = 0;
    canvas.height = 0;

    if (!best) {
      throw new Error("Could not compress this hero image to 9 MB. It was not saved to Supabase.");
    }

    const base = name.replace(/\.[^.]+$/, "") || "hero";
    return new File([best], `${base}.jpg`, { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Sends a hero file directly to Cloudinary (never touches Supabase Storage).
 * The Next.js upload route is capped near 4.5 MB, which would force a heavier
 * compress than the 9 MB target.
 */
export async function uploadHeroImage(file) {
  const payload = await prepareHeroImage(file);
  if (payload.size > 10 * 1024 * 1024) {
    throw new Error(
      "Hero image exceeds Cloudinary's 10 MB limit after encoding. It was not saved to Supabase."
    );
  }
  const signRes = await fetch("/api/admin/cloudinary-sign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ folder: "hero" }),
  });
  const sign = await signRes.json().catch(() => ({}));
  if (!signRes.ok || !sign.signature) {
    throw new Error(sign.error || "Could not start the Cloudinary upload. Image was not saved to Supabase.");
  }

  const body = new FormData();
  body.append("file", payload, payload.name);
  body.append("api_key", sign.apiKey);
  body.append("timestamp", String(sign.timestamp));
  body.append("signature", sign.signature);
  body.append("folder", sign.folder);

  const uploadRes = await fetch(`https://api.cloudinary.com/v1_1/${sign.cloudName}/image/upload`, {
    method: "POST",
    body,
  });
  const data = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !data.secure_url) {
    throw new Error(data?.error?.message || "Cloudinary rejected this hero image. It was not saved to Supabase.");
  }
  return data.secure_url;
}

/**
 * Uploads one image straight to Cloudinary.
 * The file never passes through Supabase Storage. The 900 MB safety limit
 * is enforced on the server only for a Supabase write, which this path does not do.
 */
export async function uploadSingleImage(file, { signal, folder = "portfolio" } = {}) {
  const formattedTitle = formatTitleFromFilename(file.name);
  const cloudinaryLimit = 9.5 * 1024 * 1024;

  let uploadBlob = file;
  let uploadFilename = file.name;
  let fallbackWidth = 0;
  let fallbackHeight = 0;
  let requestedFormat;

  if (isWebNativeImage(file) && file.size <= cloudinaryLimit) {
    // Upload untouched so the original ICC color profile (Display P3 / Adobe RGB / sRGB)
    // and full sharpness stay completely intact.
    const dims = await readImageDimensions(file);
    fallbackWidth = dims.width;
    fallbackHeight = dims.height;
  } else if (isTiffFile(file) && file.size <= cloudinaryLimit) {
    // Let Cloudinary convert TIFFs under 9.5 MB with full ICC color management
    // instead of decoding them through unmanaged browser UTIF.
    requestedFormat = "jpg";
  } else {
    let edge = 4096;
    let quality = 0.92;
    let compressed = await compressImageClient(file, edge, quality);
    while (compressed.blob.size > cloudinaryLimit && edge > 640) {
      if (quality > 0.72) {
        quality = Math.max(0.72, Number((quality - 0.08).toFixed(2)));
      } else {
        edge = Math.round(edge * 0.82);
      }
      compressed = await compressImageClient(file, edge, quality);
    }
    if (compressed.blob.size > 10 * 1024 * 1024) {
      throw new Error(
        "This image is still over Cloudinary's 10 MB upload limit after compression. It was not saved to Supabase."
      );
    }
    uploadBlob = compressed.blob;
    uploadFilename = compressed.uniqueFilename;
    fallbackWidth = compressed.width;
    fallbackHeight = compressed.height;
  }

  const signRes = await fetch("/api/admin/cloudinary-sign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestedFormat ? { folder, format: requestedFormat } : { folder }),
    signal,
  });
  const sign = await signRes.json().catch(() => ({}));
  if (!signRes.ok || !sign.signature) {
    throw new Error(sign.error || "Could not start the Cloudinary upload.");
  }

  const body = new FormData();
  body.append("file", uploadBlob, uploadFilename);
  body.append("api_key", sign.apiKey);
  body.append("timestamp", String(sign.timestamp));
  body.append("signature", sign.signature);
  body.append("folder", sign.folder);
  if (sign.format) {
    body.append("format", sign.format);
  }

  const uploadRes = await fetch(`https://api.cloudinary.com/v1_1/${sign.cloudName}/image/upload`, {
    method: "POST",
    body,
    signal,
  });
  const data = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !data.secure_url) {
    throw new Error(data?.error?.message || "Cloudinary rejected this image. It was not saved to Supabase.");
  }

  return {
    success: true,
    src: data.secure_url,
    title: formattedTitle,
    originalName: file.name,
    width: data.width || fallbackWidth,
    height: data.height || fallbackHeight,
    storage: "cloudinary",
  };
}

/**
 * Uploads multiple files sequentially with per-item progress tracking and resilient error handling.
 * Continues uploading remaining files even if an individual file fails.
 */
export async function uploadMultipleImages(files, {
  onProgress,
  onItemStart,
  onItemComplete,
  onItemError,
  signal,
  bucket = "portfolio-images",
} = {}) {
  const total = files.length;
  if (total === 0) return { success: true, files: [], errors: [] };

  const successful = [];
  const errors = [];

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const file = files[i];
    if (onItemStart) {
      onItemStart(i, file);
    }

    try {
      const folder = bucket === "artworks" ? "art_gallery" : "portfolio";
      const uploaded = await uploadSingleImage(file, { signal, folder });
      successful.push(uploaded);
      if (onItemComplete) {
        onItemComplete(i, file, uploaded);
      }
    } catch (err) {
      console.error(`Error uploading ${file.name}:`, err);
      const errorItem = {
        index: i,
        fileName: file.name,
        error: err.message || "Upload failed",
      };
      errors.push(errorItem);
      if (onItemError) {
        onItemError(i, file, err);
      }
    }

    if (onProgress) {
      const percent = Math.round(((i + 1) / total) * 90);
      onProgress(percent, i + 1, total, file);
    }
  }

  return {
    success: successful.length > 0,
    files: successful,
    errors,
  };
}
