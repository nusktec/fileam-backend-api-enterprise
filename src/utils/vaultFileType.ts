const ACCEPTED: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
  webp: "image/webp",
  gif: "image/gif",
};

export type VaultFileAssessment = {
  mimeType: string | null;
  fileType: string | null;
  issue_type: string | null;
  recommendation: string | null;
};

/** PNG and JPG receipts are valid evidence. Other extensions are the real problem. */
export function assessVaultFile(url: string | null | undefined): VaultFileAssessment {
  const clean = String(url ?? "")
    .split("?")[0]
    .split("#")[0]
    .trim();
  const dot = clean.lastIndexOf(".");
  const ext = dot >= 0 ? clean.slice(dot + 1).toLowerCase() : "";
  if (!ext || ext.length > 8 || ext.includes("/")) {
    return {
      mimeType: null,
      fileType: null,
      issue_type: null,
      recommendation: null,
    };
  }
  const mimeType = ACCEPTED[ext] ?? null;
  if (mimeType) {
    return {
      mimeType,
      fileType: ext === "jpeg" ? "jpg" : ext,
      issue_type: null,
      recommendation: null,
    };
  }
  return {
    mimeType: null,
    fileType: ext,
    issue_type: "unsupported_file_type",
    recommendation: "Upload a PNG, JPG, or PDF.",
  };
}
