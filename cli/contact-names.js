import fs from "node:fs";
import path from "node:path";

export const nameKey = name => name.trim().normalize("NFC").toLowerCase();

export function alternateName(input) {
  const name = input.trim().normalize("NFC");
  if (!name || [...name].length > 64 || name.startsWith("-") || /[\p{Cc}\p{Zl}\p{Zp}/\\]/u.test(input)) {
    throw new Error("use a contact name of 1-64 characters without control characters, slashes, or a leading dash");
  }
  return name;
}

export function findContact(name, records) {
  // Older profiles on case-sensitive filesystems can contain both Alex and alex.
  const exact = records.find(record => record.alias === name);
  if (exact) return exact;
  const key = nameKey(name);
  const matches = records.filter(record =>
    nameKey(record.alias) === key || record.names.some(other => nameKey(other) === key));
  if (matches.length > 1) throw new Error(`ambiguous contact "${name}": use ${matches.map(c => c.alias).join(" or ")}`);
  return matches[0];
}

function liveWriter(directory, entry) {
  const pid = Number(entry.split("-")[0]);
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") {
      // mkdtemp gives every attempt a unique path, even if the PID is recycled.
      try {
        fs.rmdirSync(path.join(directory, entry));
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") throw cleanupError;
      }
      return false;
    }
    if (err.code !== "EPERM") throw err;
  }
  return true;
}

// Register intent before checking for competing writers. A writer keeps its marker
// throughout the synchronous mutation; contenders withdraw and retry with jitter.
export function withContactWrite(directory, change) {
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
  const deadline = Date.now() + 5000;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const marker = fs.mkdtempSync(path.join(directory, `${process.pid}-`));
    try {
      const mine = path.basename(marker);
      const entries = fs.readdirSync(directory, { withFileTypes: true });
      const competing = entries.some(entry => entry.isDirectory() && entry.name !== mine &&
        /^[1-9]\d*-[a-zA-Z0-9]{6}$/.test(entry.name) && liveWriter(directory, entry.name));
      if (!competing) return change();
    } finally {
      fs.rmdirSync(marker);
    }
    if (Date.now() >= deadline) throw new Error("another command is updating contacts; try again");
    Atomics.wait(sleep, 0, 0, 10 + Math.floor(Math.random() * 25));
  }
}
