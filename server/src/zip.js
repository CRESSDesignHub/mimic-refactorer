// Safe archive extraction shared by the project and skill upload routes.
//
// Extracting user-supplied zips is security-sensitive (S5042): entries may
// use "../" traversal ("Zip Slip"), absolute paths, or symlink entries to
// escape the destination directory and overwrite arbitrary files. We walk
// every entry ourselves and reject anything that does not resolve strictly
// inside destDir.
import fsp from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";

function validateEntryPath(destRoot, entryName) {
  // Reject absolute paths and Windows drive / UNC paths outright.
  if (path.isAbsolute(entryName) || /^[a-zA-Z]:[\\/]/.test(entryName)) {
    throw new Error(`unsafe archive entry path: ${entryName}`);
  }
  const target = path.resolve(destRoot, entryName);
  const rel = path.relative(destRoot, target);
  // Anything that resolves outside destRoot (e.g. "../x") is traversal.
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`unsafe archive entry path: ${entryName}`);
  }
  return target;
}

// Extract the zip at zipPath into destDir (created if missing). Throws on
// traversal attempts, absolute paths, or symlink / special-file entries.
export async function safeExtractZip(zipPath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  const zip = new AdmZip(zipPath);
  for (const entry of zip.getEntries()) {
    // Unix mode lives in the external attributes' high 16 bits; header.mode
    // is not populated by every zip writer. High nibble marks file type:
    // 0o10 = regular file, 0o4 = directory, 0o12 = symlink (rejected).
    const mode =
      ((entry.header && entry.header.mode) || 0) || (entry.attr >>> 16);
    const type = (mode >> 12) & 0o17;
    if (type !== 0 && type !== 0o4 && type !== 0o10) {
      throw new Error(`unsupported archive entry type: ${entry.entryName}`);
    }
    const target = validateEntryPath(root, entry.entryName);
    if (entry.isDirectory) {
      await fsp.mkdir(target, { recursive: true });
      continue;
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, entry.getData());
    // Preserve the executable bit for regular files (e.g. helper scripts).
    if (mode & 0o111) {
      await fsp.chmod(target, mode & 0o777);
    }
  }
}
