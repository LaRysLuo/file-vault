'use strict';

const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

module.exports = async function applyWindowsIcon(context) {
  if (context.electronPlatformName !== 'win32') return;

  const projectDirectory = context.packager.projectDir;
  const executable = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.exe`
  );
  const icon = path.join(projectDirectory, 'build', 'icon.ico');
  const temporaryExecutable = path.join(context.appOutDir, 'file-vault-resource-edit.exe');
  const rcedit = path.join(projectDirectory, 'scripts', 'vendor', 'rcedit-x64.exe');
  const version = context.packager.appInfo.version;

  await fsp.copyFile(executable, temporaryExecutable);
  try {
    await execFileAsync(rcedit, [
      temporaryExecutable,
      '--set-icon', icon,
      '--set-file-version', version,
      '--set-product-version', version,
      '--set-version-string', 'ProductName', '文件保险箱',
      '--set-version-string', 'FileDescription', '文件保险箱',
      '--set-version-string', 'OriginalFilename', '文件保险箱.exe'
    ]);
    await fsp.copyFile(temporaryExecutable, executable);
  } finally {
    await fsp.rm(temporaryExecutable, { force: true });
  }
};
