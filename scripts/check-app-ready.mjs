import { pathToFileURL } from "node:url";

// The anonymous status endpoint also returns HTTP 200 for a database outage.
export async function appReady(url) {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(4000) });
    const status = response.ok ? (await response.json()).summary?.overall : undefined;
    return status === "healthy" || status === "warning";
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await appReady(process.argv[2])) process.exitCode = 1;
}
