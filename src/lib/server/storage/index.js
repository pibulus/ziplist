import { env } from "$env/dynamic/private";
import path from "path";
import { FileSystemAdapter } from "./FileSystemAdapter.js";
import { MemoryAdapter } from "./MemoryAdapter.js";
import { NetlifyBlobsAdapter } from "./NetlifyBlobsAdapter.js";

function createStorage() {
  const requestedAdapter = env.ZIPLIST_STORAGE_ADAPTER?.trim();
  const isProduction =
    process.env.NODE_ENV === "production" ||
    env.NETLIFY === "true" ||
    process.env.NETLIFY === "true";

  if (requestedAdapter === "memory") {
    if (isProduction) {
      throw new Error(
        "ZIPLIST_STORAGE_ADAPTER=memory is not allowed in production (it wipes licences on cold start)",
      );
    }
    return new MemoryAdapter();
  }

  const isNetlifyProd =
    requestedAdapter === "netlify-blobs" ||
    Boolean(
      env.NETLIFY === "true" ||
      process.env.NETLIFY === "true" ||
      process.env.NETLIFY_BLOBS_CONTEXT ||
      process.env.AWS_LAMBDA_FUNCTION_NAME,
    );

  if (isNetlifyProd) {
    return new NetlifyBlobsAdapter();
  }

  const isServerless = Boolean(
    env.NETLIFY ||
    process.env.NETLIFY ||
    env.VERCEL ||
    process.env.VERCEL ||
    process.env.AWS_LAMBDA_FUNCTION_NAME,
  );

  if (isServerless) {
    // No durable adapter chosen for a serverless runtime: fail closed rather
    // than silently persisting payments/licences to an ephemeral tmpdir.
    throw new Error(
      "No durable storage adapter configured for this serverless runtime (set ZIPLIST_STORAGE_ADAPTER=netlify-blobs)",
    );
  }

  const defaultDir = path.join(process.cwd(), "data");

  const dataDir = env.ZIPLIST_DATA_DIR?.trim() || defaultDir;

  return new FileSystemAdapter(dataDir);
}

export const storage = createStorage();
