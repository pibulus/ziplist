/**
 * Auto-dash 4-word passkeys as they are typed while keeping pasted sync links,
 * URLs, and legacy SS-/ZL- codes untouched.
 */
export function formatPasskeyInput(rawValue) {
  const value = String(rawValue ?? "");
  if (!value) return "";

  const trimmed = value.trim();
  if (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("#") ||
    trimmed.includes("?")
  ) {
    return value;
  }

  if (/^(?:SS|ZL)-/i.test(trimmed)) {
    return value;
  }

  const trailingSeparator = /[\s_-]+$/.test(value);
  const words = value
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, "")
    .split(/[\s_-]+/)
    .filter(Boolean)
    .slice(0, 4);

  if (words.length === 0) return "";
  const joined = words.join("-");
  if (trailingSeparator && words.length < 4) {
    return `${joined}-`;
  }
  return joined;
}

/**
 * Convert any stored custom avatar data URI (including WebP) into a compact
 * JPEG data URI so server-side resvg can embed it into the emailed card PNG.
 */
export async function toEmailAvatarDataUri(dataUri) {
  if (typeof dataUri !== "string") return "";
  const clean = dataUri.trim();
  if (!clean) return "";
  if (/^data:image\/(?:png|jpeg|jpg);base64,/i.test(clean)) {
    return clean;
  }
  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    !/^data:image\/(?:webp|gif);base64,/i.test(clean)
  ) {
    return "";
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 128;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve("");
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        resolve(canvas.toDataURL("image/jpeg", 0.88));
      } catch {
        resolve("");
      }
    };
    img.onerror = () => resolve("");
    img.src = clean;
  });
}
