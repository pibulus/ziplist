const SHORT_MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];

/**
 * Format the minted-on-card term label (e.g. `FOREVER`, `GOOD TIL DEC 2027`, `LAPSED NOV 2026`).
 */
export function formatPassportTermLabel({
  isLifetime = false,
  expiry = null,
  daysLeft = null,
} = {}) {
  if (isLifetime) return "FOREVER";
  if (!(expiry instanceof Date) || Number.isNaN(expiry.getTime())) return "";
  const active =
    typeof daysLeft === "number" ? daysLeft > 0 : expiry.getTime() > Date.now();
  const label = `${SHORT_MONTHS[expiry.getUTCMonth()]} ${expiry.getUTCFullYear()}`;
  return `${active ? "GOOD TIL" : "LAPSED"} ${label}`;
}

/**
 * Format the minted-on-card device-sync status label.
 */
export function formatPassportSyncStatus({ status = "", peers = 0 } = {}) {
  if (status === "mismatch") return "RE-LINK NEEDED";
  if (status === "error" || status === "unavailable") return "SYNC RESTING";
  if (status === "connecting" || status === "disconnected") return "LINKING…";
  if (status === "connected" && peers > 1) return `LINKED · ${peers} DEVICES`;
  return "THIS DEVICE";
}
