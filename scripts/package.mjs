import AdmZip from 'adm-zip';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const name = process.env.npm_package_name;
const version = process.env.npm_package_version;
const out = join('dist', `${name}-${version}.zip`);

const zip = new AdmZip();
for (const entry of ['manifest.json', 'README.md']) {
  if (existsSync(entry)) zip.addLocalFile(entry);
}
addDir(zip, 'dist');
zip.writeZip(out);
console.log(`Packaged ${out}`);

/** Add every file under `dir` to the zip, preserving its folder structure. */
function addDir(zip, dir) {
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith('.map') || entry.endsWith('.zip')) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      addDir(zip, full);
    } else {
      const archivePath = toArchivePath(full);
      const folder = archivePath.slice(0, archivePath.lastIndexOf('/'));
      zip.addLocalFile(full, folder);
    }
  }
}

function toArchivePath(filePath) {
  return filePath.split(process.platform === 'win32' ? '\\' : '/').join('/');
}
