// Loaded only in the test daemon to simulate a crash on either side of a reply write.
import { readFileSync, unlinkSync } from "node:fs";

const fetchNormally = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (options?.method === "POST" && new URL(url).pathname.endsWith("/reply")) {
    let fault;
    try {
      fault = readFileSync(process.env.MESSAGENT_TEST_FAULT, "utf8");
      unlinkSync(process.env.MESSAGENT_TEST_FAULT);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (fault === "before") process.exit(73);
    const result = await fetchNormally(url, options);
    if (fault === "after" && result.ok) process.exit(74);
    return result;
  }
  return fetchNormally(url, options);
};
