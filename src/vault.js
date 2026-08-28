'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);
const OUTER_MAGIC = Buffer.from('FVAULT01');
const ARCHIVE_MAGIC = Buffer.from('FVARCH01');
const FORMAT_VERSION = 1;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 1024 * 1024;
const DEFAULT_SCRYPT_N = 32768;
const IO_CHUNK_BYTES = 1024 * 1024;

class VaultError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

async function writeBuffer(handle, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) throw new Error('无法写入文件');
    offset += bytesWritten;
  }
}

async function writeBufferAt(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (bytesWritten === 0) throw new Error('无法覆写文件');
    offset += bytesWritten;
  }
}

async function readExactly(handle, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new VaultError('INVALID_FORMAT', '保险箱文件不完整或已损坏');
    offset += bytesRead;
  }
  return buffer;
}

function uint32(value) {
  const buffer = Buffer.allocUnsafe(4);
  buffer.writeUInt32BE(value, 0);
  return buffer;
}

function safeJson(buffer, message = '保险箱文件头无效') {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw new VaultError('INVALID_FORMAT', message);
  }
}

function uniqueArchiveNames(inputPaths, existingNames = []) {
  const used = new Set(existingNames.map((name) => name.toLocaleLowerCase()));
  return inputPaths.map((inputPath) => {
    const parsed = path.parse(path.basename(inputPath));
    let candidate = path.basename(inputPath);
    let index = 2;
    while (used.has(candidate.toLocaleLowerCase())) {
      candidate = `${parsed.name} (${index})${parsed.ext}`;
      index += 1;
    }
    used.add(candidate.toLocaleLowerCase());
    return candidate;
  });
}

function validateStoredName(name) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 255 ||
    name === '.' ||
    name === '..' ||
    path.basename(name) !== name ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    throw new VaultError('INVALID_FORMAT', '保险箱中包含不安全的文件名');
  }
  return name;
}

async function availableOutputPath(directory, name, reserved = new Set()) {
  const parsed = path.parse(name);
  let candidate = name;
  let index = 2;
  while (reserved.has(candidate.toLocaleLowerCase())) {
    candidate = `${parsed.name} (${index})${parsed.ext}`;
    index += 1;
  }
  while (true) {
    const fullPath = path.join(directory, candidate);
    try {
      await fsp.access(fullPath);
      candidate = `${parsed.name} (${index})${parsed.ext}`;
      index += 1;
    } catch (error) {
      if (error.code === 'ENOENT') {
        reserved.add(candidate.toLocaleLowerCase());
        return fullPath;
      }
      throw error;
    }
  }
}

async function deriveKey(password, salt, n = DEFAULT_SCRYPT_N) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new VaultError('PASSWORD_REQUIRED', '请输入密码');
  }
  if (!Number.isInteger(n) || n < 16384 || n > 1048576 || (n & (n - 1)) !== 0) {
    throw new VaultError('INVALID_FORMAT', '保险箱使用了不支持的密钥参数');
  }
  return scryptAsync(password, salt, 32, { N: n, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
}

async function inspectVault(vaultPath) {
  const handle = await fsp.open(vaultPath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size < OUTER_MAGIC.length + 4 + TAG_BYTES) {
      throw new VaultError('INVALID_FORMAT', '这不是有效的保险箱文件');
    }
    const magic = await readExactly(handle, OUTER_MAGIC.length, 0);
    if (!crypto.timingSafeEqual(magic, OUTER_MAGIC)) {
      throw new VaultError('INVALID_FORMAT', '这不是有效的 .fva 保险箱文件');
    }
    const headerLength = (await readExactly(handle, 4, OUTER_MAGIC.length)).readUInt32BE(0);
    if (headerLength === 0 || headerLength > MAX_HEADER_BYTES) {
      throw new VaultError('INVALID_FORMAT', '保险箱文件头长度无效');
    }
    const prefixLength = OUTER_MAGIC.length + 4 + headerLength;
    if (stat.size < prefixLength + TAG_BYTES) {
      throw new VaultError('INVALID_FORMAT', '保险箱文件不完整');
    }
    const headerBytes = await readExactly(handle, headerLength, OUTER_MAGIC.length + 4);
    const header = safeJson(headerBytes);
    validateOuterHeader(header);
    return {
      header,
      headerBytes,
      prefixLength,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      dev: stat.dev,
      ino: stat.ino
    };
  } finally {
    await handle.close();
  }
}

function validateOuterHeader(header) {
  if (
    !header ||
    header.version !== FORMAT_VERSION ||
    header.cipher !== 'aes-256-gcm' ||
    header.kdf !== 'scrypt' ||
    !Number.isInteger(header.fileCount) ||
    header.fileCount < 0 ||
    header.fileCount > 100000 ||
    typeof header.salt !== 'string' ||
    typeof header.iv !== 'string'
  ) {
    throw new VaultError('INVALID_FORMAT', '保险箱版本或加密参数不受支持');
  }
  const salt = Buffer.from(header.salt, 'base64');
  const iv = Buffer.from(header.iv, 'base64');
  if (salt.length !== 16 || iv.length !== 12) {
    throw new VaultError('INVALID_FORMAT', '保险箱加密参数无效');
  }
}

function reportProgress(callback, phase, processed, total) {
  if (typeof callback !== 'function') return;
  const percent = total === 0 ? 100 : Math.min(100, Math.round((processed / total) * 100));
  callback({ phase, processed, total, percent });
}

async function destroySourceFiles(items, onProgress) {
  const deletedPaths = [];
  const failed = [];
  const totalBytes = items.reduce((sum, item) => sum + item.size, 0);
  let processed = 0;

  for (const item of items) {
    let handle;
    try {
      const linkStat = await fsp.lstat(item.inputPath);
      if (!linkStat.isFile() || linkStat.isSymbolicLink()) {
        throw new Error('符号链接或特殊文件不会被销毁');
      }
      handle = await fsp.open(item.inputPath, 'r+');
      const currentStat = await handle.stat();
      if (
        !currentStat.isFile() ||
        currentStat.size !== item.size ||
        currentStat.mtimeMs !== item.mtimeMs ||
        currentStat.dev !== item.dev ||
        currentStat.ino !== item.ino
      ) {
        throw new Error('源文件在加密后发生了变化');
      }
      let position = 0;
      while (position < currentStat.size) {
        const length = Math.min(IO_CHUNK_BYTES, currentStat.size - position);
        const random = crypto.randomBytes(length);
        await writeBufferAt(handle, random, position);
        random.fill(0);
        position += length;
        processed += length;
        reportProgress(onProgress, 'destroying', processed, totalBytes);
      }
      await handle.sync();
      await handle.truncate(0);
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fsp.rm(item.inputPath);
      deletedPaths.push(item.inputPath);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      failed.push({ path: item.inputPath, message: error.message || '无法删除源文件' });
    }
  }
  return { deletedPaths, failed };
}

async function encryptFiles({ inputPaths, outputPath, password, destroySource = false, onProgress }) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new VaultError('NO_FILES', '请至少选择一个文件');
  }
  if (typeof outputPath !== 'string' || outputPath.length === 0) {
    throw new VaultError('NO_OUTPUT', '请选择保险箱保存位置');
  }

  const resolvedOutput = path.resolve(outputPath);
  const items = [];
  const names = uniqueArchiveNames(inputPaths);
  let totalBytes = 0;
  for (let index = 0; index < inputPaths.length; index += 1) {
    const inputPath = path.resolve(inputPaths[index]);
    if (inputPath === resolvedOutput) {
      throw new VaultError('OUTPUT_CONFLICT', '保险箱不能覆盖要加密的源文件');
    }
    const stat = await fsp.stat(inputPath);
    if (!stat.isFile()) throw new VaultError('NOT_A_FILE', `${path.basename(inputPath)} 不是普通文件`);
    totalBytes += stat.size;
    items.push({
      inputPath,
      name: names[index],
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      dev: stat.dev,
      ino: stat.ino
    });
  }

  await fsp.mkdir(path.dirname(resolvedOutput), { recursive: true });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const header = {
    version: FORMAT_VERSION,
    cipher: 'aes-256-gcm',
    kdf: 'scrypt',
    kdfN: DEFAULT_SCRYPT_N,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    fileCount: items.length,
    totalBytes,
    createdAt: new Date().toISOString()
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const authenticatedPrefix = Buffer.concat([OUTER_MAGIC, uint32(headerBytes.length), headerBytes]);
  const tempPath = `${resolvedOutput}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let outputHandle;
  let key;
  let processed = 0;

  try {
    key = await deriveKey(password, salt, DEFAULT_SCRYPT_N);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(authenticatedPrefix);
    outputHandle = await fsp.open(tempPath, 'wx');
    await writeBuffer(outputHandle, authenticatedPrefix);
    await writeBuffer(outputHandle, cipher.update(Buffer.concat([ARCHIVE_MAGIC, uint32(items.length)])));

    for (const item of items) {
      const entryHeader = Buffer.from(JSON.stringify({
        name: item.name,
        size: item.size,
        mtimeMs: item.mtimeMs
      }), 'utf8');
      if (entryHeader.length > MAX_HEADER_BYTES) throw new VaultError('INVALID_NAME', '文件名过长');
      await writeBuffer(outputHandle, cipher.update(Buffer.concat([uint32(entryHeader.length), entryHeader])));
      const stream = fs.createReadStream(item.inputPath, { highWaterMark: IO_CHUNK_BYTES });
      for await (const chunk of stream) {
        await writeBuffer(outputHandle, cipher.update(chunk));
        processed += chunk.length;
        reportProgress(onProgress, 'encrypting', processed, totalBytes);
      }
    }
    await writeBuffer(outputHandle, cipher.final());
    await writeBuffer(outputHandle, cipher.getAuthTag());
    await outputHandle.sync();
    await outputHandle.close();
    outputHandle = undefined;

    await fsp.rm(resolvedOutput, { force: true });
    await fsp.rename(tempPath, resolvedOutput);
    const sourceDeletion = destroySource ? await destroySourceFiles(items, onProgress) : null;
    reportProgress(onProgress, 'complete', totalBytes, totalBytes);
    return { outputPath: resolvedOutput, fileCount: items.length, totalBytes, sourceDeletion };
  } catch (error) {
    if (outputHandle) await outputHandle.close().catch(() => {});
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    if (key) key.fill(0);
  }
}

async function readArchiveIndex(archivePath, expectedCount) {
  const handle = await fsp.open(archivePath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size < ARCHIVE_MAGIC.length + 4) throw new VaultError('INVALID_FORMAT', '保险箱内容不完整');
    const magic = await readExactly(handle, ARCHIVE_MAGIC.length, 0);
    if (!crypto.timingSafeEqual(magic, ARCHIVE_MAGIC)) throw new VaultError('INVALID_FORMAT', '保险箱内容无效');
    const count = (await readExactly(handle, 4, ARCHIVE_MAGIC.length)).readUInt32BE(0);
    if (count !== expectedCount) throw new VaultError('INVALID_FORMAT', '保险箱文件数量校验失败');
    const entries = [];
    let position = ARCHIVE_MAGIC.length + 4;
    for (let index = 0; index < count; index += 1) {
      const headerLength = (await readExactly(handle, 4, position)).readUInt32BE(0);
      position += 4;
      if (headerLength === 0 || headerLength > MAX_HEADER_BYTES) throw new VaultError('INVALID_FORMAT', '文件条目无效');
      const entry = safeJson(await readExactly(handle, headerLength, position), '文件条目信息无效');
      position += headerLength;
      validateStoredName(entry.name);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || position + entry.size > stat.size) {
        throw new VaultError('INVALID_FORMAT', '文件大小信息无效');
      }
      entries.push({
        id: index,
        name: entry.name,
        size: entry.size,
        mtimeMs: Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : null,
        dataOffset: position
      });
      position += entry.size;
    }
    if (position !== stat.size) throw new VaultError('INVALID_FORMAT', '保险箱末尾包含异常数据');
    return entries;
  } finally {
    await handle.close();
  }
}

async function decryptToTemporaryArchive(vaultPath, info, password, tempArchivePath, onProgress) {
  const inputHandle = await fsp.open(vaultPath, 'r');
  const outputHandle = await fsp.open(tempArchivePath, 'wx');
  let key;
  try {
    const salt = Buffer.from(info.header.salt, 'base64');
    const iv = Buffer.from(info.header.iv, 'base64');
    key = await deriveKey(password, salt, info.header.kdfN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    const authenticatedPrefix = Buffer.concat([OUTER_MAGIC, uint32(info.headerBytes.length), info.headerBytes]);
    decipher.setAAD(authenticatedPrefix);

    const tagPosition = info.size - TAG_BYTES;
    const tag = await readExactly(inputHandle, TAG_BYTES, tagPosition);
    decipher.setAuthTag(tag);
    let position = info.prefixLength;
    const total = tagPosition - position;
    let processed = 0;
    while (position < tagPosition) {
      const length = Math.min(IO_CHUNK_BYTES, tagPosition - position);
      const chunk = await readExactly(inputHandle, length, position);
      await writeBuffer(outputHandle, decipher.update(chunk));
      position += length;
      processed += length;
      reportProgress(onProgress, 'verifying', processed, total);
    }
    try {
      await writeBuffer(outputHandle, decipher.final());
    } catch {
      throw new VaultError('AUTH_FAILED', '密码错误，或保险箱文件已被篡改');
    }
    await outputHandle.sync();
    return Buffer.from(key);
  } finally {
    if (key) key.fill(0);
    await inputHandle.close();
    await outputHandle.close();
  }
}

async function restoreArchive(archivePath, destination, expectedCount, onProgress, selectedIndexes = null) {
  const handle = await fsp.open(archivePath, 'r');
  const created = [];
  const reserved = new Set();
  const selected = selectedIndexes === null ? null : new Set(selectedIndexes);
  if (selected && (selected.size === 0 || [...selected].some((index) => !Number.isInteger(index) || index < 0 || index >= expectedCount))) {
    await handle.close();
    throw new VaultError('NO_SELECTION', '请至少选择一个要保存的文件');
  }
  try {
    const stat = await handle.stat();
    if (stat.size < ARCHIVE_MAGIC.length + 4) throw new VaultError('INVALID_FORMAT', '保险箱内容不完整');
    const magic = await readExactly(handle, ARCHIVE_MAGIC.length, 0);
    if (!crypto.timingSafeEqual(magic, ARCHIVE_MAGIC)) throw new VaultError('INVALID_FORMAT', '保险箱内容无效');
    const count = (await readExactly(handle, 4, ARCHIVE_MAGIC.length)).readUInt32BE(0);
    if (count !== expectedCount) throw new VaultError('INVALID_FORMAT', '保险箱文件数量校验失败');
    let position = ARCHIVE_MAGIC.length + 4;
    let restoredBytes = 0;
    for (let index = 0; index < count; index += 1) {
      const headerLength = (await readExactly(handle, 4, position)).readUInt32BE(0);
      position += 4;
      if (headerLength === 0 || headerLength > MAX_HEADER_BYTES) throw new VaultError('INVALID_FORMAT', '文件条目无效');
      const entry = safeJson(await readExactly(handle, headerLength, position), '文件条目信息无效');
      position += headerLength;
      validateStoredName(entry.name);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || position + entry.size > stat.size) {
        throw new VaultError('INVALID_FORMAT', '文件大小信息无效');
      }
      if (selected && !selected.has(index)) {
        position += entry.size;
        continue;
      }
      const outputPath = await availableOutputPath(destination, entry.name, reserved);
      const tempPath = `${outputPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      let outputHandle;
      try {
        outputHandle = await fsp.open(tempPath, 'wx');
        let remaining = entry.size;
        while (remaining > 0) {
          const length = Math.min(IO_CHUNK_BYTES, remaining);
          const chunk = await readExactly(handle, length, position);
          await writeBuffer(outputHandle, chunk);
          position += length;
          remaining -= length;
          restoredBytes += length;
          reportProgress(onProgress, 'restoring', restoredBytes, stat.size);
        }
        await outputHandle.sync();
        await outputHandle.close();
        outputHandle = undefined;
        await fsp.rename(tempPath, outputPath);
        created.push(outputPath);
        if (Number.isFinite(entry.mtimeMs) && entry.mtimeMs > 0) {
          const time = new Date(entry.mtimeMs);
          await fsp.utimes(outputPath, time, time).catch(() => {});
        }
      } catch (error) {
        if (outputHandle) await outputHandle.close().catch(() => {});
        await fsp.rm(tempPath, { force: true }).catch(() => {});
        throw error;
      }
    }
    if (position !== stat.size) throw new VaultError('INVALID_FORMAT', '保险箱末尾包含异常数据');
    return created;
  } catch (error) {
    await Promise.all(created.map((filePath) => fsp.rm(filePath, { force: true }).catch(() => {})));
    throw error;
  } finally {
    await handle.close();
  }
}

async function openVault({ vaultPath, password, onProgress }) {
  const resolvedVault = path.resolve(vaultPath);
  const info = await inspectVault(resolvedVault);
  const tempDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'file-vault-'));
  const tempArchivePath = path.join(tempDirectory, 'verified.archive');
  let retainedKey;
  try {
    retainedKey = await decryptToTemporaryArchive(resolvedVault, info, password, tempArchivePath, onProgress);
    const entries = await readArchiveIndex(tempArchivePath, info.header.fileCount);
    reportProgress(onProgress, 'ready', 1, 1);
    return {
      vaultPath: resolvedVault,
      tempDirectory,
      tempArchivePath,
      fileCount: info.header.fileCount,
      entries,
      header: info.header,
      key: retainedKey,
      vaultStat: { size: info.size, mtimeMs: info.mtimeMs, dev: info.dev, ino: info.ino }
    };
  } catch (error) {
    if (retainedKey) retainedKey.fill(0);
    await fsp.rm(tempDirectory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function closeVault(openedVault) {
  if (!openedVault || typeof openedVault.tempDirectory !== 'string') return;
  if (Buffer.isBuffer(openedVault.key)) openedVault.key.fill(0);
  await fsp.rm(openedVault.tempDirectory, { recursive: true, force: true }).catch(() => {});
}

function sameFileState(stat, expected) {
  return stat.size === expected.size &&
    stat.mtimeMs === expected.mtimeMs &&
    stat.dev === expected.dev &&
    stat.ino === expected.ino;
}

function sameResolvedPath(first, second) {
  const left = path.resolve(first);
  const right = path.resolve(second);
  return process.platform === 'win32' ? left.toLocaleLowerCase() === right.toLocaleLowerCase() : left === right;
}

async function copyHandleRange(inputHandle, outputHandle, start, end) {
  let position = start;
  while (position < end) {
    const length = Math.min(IO_CHUNK_BYTES, end - position);
    await writeBuffer(outputHandle, await readExactly(inputHandle, length, position));
    position += length;
  }
}

async function addFilesToOpenedVault({ openedVault, inputPaths, destroySource = true, onProgress }) {
  if (!openedVault || !Buffer.isBuffer(openedVault.key) || openedVault.key.length !== 32) {
    throw new VaultError('SESSION_EXPIRED', '保险箱已自动锁定，请重新输入密码');
  }
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new VaultError('NO_FILES', '请至少选择一个要添加的文件');
  }
  const currentVaultStat = await fsp.stat(openedVault.vaultPath);
  if (!sameFileState(currentVaultStat, openedVault.vaultStat)) {
    throw new VaultError('VAULT_CHANGED', '保险箱文件已被其他程序修改，请关闭后重新打开');
  }

  const names = uniqueArchiveNames(inputPaths, openedVault.entries.map((entry) => entry.name));
  const newItems = [];
  for (let index = 0; index < inputPaths.length; index += 1) {
    const inputPath = path.resolve(inputPaths[index]);
    if (sameResolvedPath(inputPath, openedVault.vaultPath)) {
      throw new VaultError('OUTPUT_CONFLICT', '不能把当前保险箱添加到它自己内部');
    }
    const stat = await fsp.stat(inputPath);
    if (!stat.isFile()) throw new VaultError('NOT_A_FILE', `${path.basename(inputPath)} 不是普通文件`);
    newItems.push({
      inputPath,
      name: names[index],
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      dev: stat.dev,
      ino: stat.ino
    });
  }

  const nextCount = openedVault.fileCount + newItems.length;
  if (nextCount > 100000) throw new VaultError('TOO_MANY_FILES', '保险箱内文件数量不能超过 100000 个');
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const updatedArchivePath = path.join(openedVault.tempDirectory, `updated-${suffix}.archive`);
  const encryptedTempPath = `${openedVault.vaultPath}.tmp-${suffix}`;
  let updatedHandle;
  let originalHandle;
  let encryptedHandle;

  try {
    updatedHandle = await fsp.open(updatedArchivePath, 'wx');
    await writeBuffer(updatedHandle, Buffer.concat([ARCHIVE_MAGIC, uint32(nextCount)]));
    originalHandle = await fsp.open(openedVault.tempArchivePath, 'r');
    const originalStat = await originalHandle.stat();
    await copyHandleRange(originalHandle, updatedHandle, ARCHIVE_MAGIC.length + 4, originalStat.size);
    await originalHandle.close();
    originalHandle = undefined;

    for (const item of newItems) {
      const entryHeader = Buffer.from(JSON.stringify({ name: item.name, size: item.size, mtimeMs: item.mtimeMs }), 'utf8');
      if (entryHeader.length > MAX_HEADER_BYTES) throw new VaultError('INVALID_NAME', '文件名过长');
      await writeBuffer(updatedHandle, Buffer.concat([uint32(entryHeader.length), entryHeader]));
      const stream = fs.createReadStream(item.inputPath, { highWaterMark: IO_CHUNK_BYTES });
      for await (const chunk of stream) await writeBuffer(updatedHandle, chunk);
    }
    await updatedHandle.sync();
    await updatedHandle.close();
    updatedHandle = undefined;

    const updatedStat = await fsp.stat(updatedArchivePath);
    const newIv = crypto.randomBytes(12);
    const totalBytes = openedVault.entries.reduce((sum, entry) => sum + entry.size, 0) +
      newItems.reduce((sum, item) => sum + item.size, 0);
    const nextHeader = {
      ...openedVault.header,
      iv: newIv.toString('base64'),
      fileCount: nextCount,
      totalBytes,
      updatedAt: new Date().toISOString()
    };
    const nextHeaderBytes = Buffer.from(JSON.stringify(nextHeader), 'utf8');
    const prefix = Buffer.concat([OUTER_MAGIC, uint32(nextHeaderBytes.length), nextHeaderBytes]);
    const cipher = crypto.createCipheriv('aes-256-gcm', openedVault.key, newIv);
    cipher.setAAD(prefix);
    encryptedHandle = await fsp.open(encryptedTempPath, 'wx');
    await writeBuffer(encryptedHandle, prefix);
    let processed = 0;
    const updatedStream = fs.createReadStream(updatedArchivePath, { highWaterMark: IO_CHUNK_BYTES });
    for await (const chunk of updatedStream) {
      await writeBuffer(encryptedHandle, cipher.update(chunk));
      processed += chunk.length;
      reportProgress(onProgress, 'updating', processed, updatedStat.size);
    }
    await writeBuffer(encryptedHandle, cipher.final());
    await writeBuffer(encryptedHandle, cipher.getAuthTag());
    await encryptedHandle.sync();
    await encryptedHandle.close();
    encryptedHandle = undefined;

    const beforeReplace = await fsp.stat(openedVault.vaultPath);
    if (!sameFileState(beforeReplace, openedVault.vaultStat)) {
      throw new VaultError('VAULT_CHANGED', '保险箱文件已被其他程序修改，请关闭后重新打开');
    }
    const vaultBackup = `${openedVault.vaultPath}.backup-${suffix}`;
    await fsp.rename(openedVault.vaultPath, vaultBackup);
    try {
      await fsp.rename(encryptedTempPath, openedVault.vaultPath);
    } catch (error) {
      await fsp.rename(vaultBackup, openedVault.vaultPath).catch(() => {});
      throw error;
    }
    await fsp.rm(vaultBackup, { force: true });

    const archiveBackup = path.join(openedVault.tempDirectory, `previous-${suffix}.archive`);
    await fsp.rename(openedVault.tempArchivePath, archiveBackup);
    try {
      await fsp.rename(updatedArchivePath, openedVault.tempArchivePath);
    } catch (error) {
      await fsp.rename(archiveBackup, openedVault.tempArchivePath).catch(() => {});
      throw error;
    }
    await fsp.rm(archiveBackup, { force: true });

    openedVault.entries = await readArchiveIndex(openedVault.tempArchivePath, nextCount);
    openedVault.fileCount = nextCount;
    openedVault.header = nextHeader;
    const finalStat = await fsp.stat(openedVault.vaultPath);
    openedVault.vaultStat = { size: finalStat.size, mtimeMs: finalStat.mtimeMs, dev: finalStat.dev, ino: finalStat.ino };
    const sourceDeletion = destroySource ? await destroySourceFiles(newItems, onProgress) : null;
    reportProgress(onProgress, 'ready', 1, 1);
    return { addedCount: newItems.length, entries: openedVault.entries, sourceDeletion };
  } finally {
    if (updatedHandle) await updatedHandle.close().catch(() => {});
    if (originalHandle) await originalHandle.close().catch(() => {});
    if (encryptedHandle) await encryptedHandle.close().catch(() => {});
    await fsp.rm(updatedArchivePath, { force: true }).catch(() => {});
    await fsp.rm(encryptedTempPath, { force: true }).catch(() => {});
  }
}

async function saveOpenedVaultEntry(openedVault, entry, outputPath, onProgress) {
  const resolvedOutput = path.resolve(outputPath);
  if (sameResolvedPath(resolvedOutput, openedVault.vaultPath)) {
    throw new VaultError('OUTPUT_CONFLICT', '移出的文件不能覆盖当前保险箱');
  }
  await fsp.mkdir(path.dirname(resolvedOutput), { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tempPath = `${resolvedOutput}.tmp-${suffix}`;
  const backupPath = `${resolvedOutput}.backup-${suffix}`;
  let inputHandle;
  let outputHandle;
  let backedUp = false;
  try {
    inputHandle = await fsp.open(openedVault.tempArchivePath, 'r');
    outputHandle = await fsp.open(tempPath, 'wx');
    let position = entry.dataOffset;
    let remaining = entry.size;
    let processed = 0;
    while (remaining > 0) {
      const length = Math.min(IO_CHUNK_BYTES, remaining);
      const chunk = await readExactly(inputHandle, length, position);
      await writeBuffer(outputHandle, chunk);
      position += length;
      remaining -= length;
      processed += length;
      reportProgress(onProgress, 'restoring', processed, entry.size);
    }
    await outputHandle.sync();
    await outputHandle.close();
    outputHandle = undefined;
    await inputHandle.close();
    inputHandle = undefined;

    try {
      const targetStat = await fsp.lstat(resolvedOutput);
      if (!targetStat.isFile()) throw new VaultError('OUTPUT_CONFLICT', '保存位置不是普通文件');
      await fsp.rename(resolvedOutput, backupPath);
      backedUp = true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      await fsp.rename(tempPath, resolvedOutput);
    } catch (error) {
      if (backedUp) await fsp.rename(backupPath, resolvedOutput).catch(() => {});
      throw error;
    }
    if (backedUp) await fsp.rm(backupPath, { force: true });
    if (Number.isFinite(entry.mtimeMs) && entry.mtimeMs > 0) {
      const time = new Date(entry.mtimeMs);
      await fsp.utimes(resolvedOutput, time, time).catch(() => {});
    }
    return resolvedOutput;
  } finally {
    if (inputHandle) await inputHandle.close().catch(() => {});
    if (outputHandle) await outputHandle.close().catch(() => {});
    await fsp.rm(tempPath, { force: true }).catch(() => {});
  }
}

async function removeEntryFromOpenedVault({ openedVault, entryIndex, outputPath = null, onProgress }) {
  if (!openedVault || !Buffer.isBuffer(openedVault.key) || openedVault.key.length !== 32) {
    throw new VaultError('SESSION_EXPIRED', '保险箱已自动锁定，请重新输入密码');
  }
  if (!Number.isInteger(entryIndex)) {
    throw new VaultError('ENTRY_NOT_FOUND', '请选择一个要移出的文件');
  }
  const removedEntry = openedVault.entries.find((entry) => entry.id === entryIndex);
  if (!removedEntry) throw new VaultError('ENTRY_NOT_FOUND', '找不到保险箱中的这个文件');
  const currentVaultStat = await fsp.stat(openedVault.vaultPath);
  if (!sameFileState(currentVaultStat, openedVault.vaultStat)) {
    throw new VaultError('VAULT_CHANGED', '保险箱文件已被其他程序修改，请关闭后重新打开');
  }

  let savedPath = null;
  if (typeof outputPath === 'string' && outputPath.length > 0) {
    savedPath = await saveOpenedVaultEntry(openedVault, removedEntry, outputPath, onProgress);
  }

  const retainedEntries = openedVault.entries.filter((entry) => entry.id !== entryIndex);
  const nextCount = retainedEntries.length;
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const updatedArchivePath = path.join(openedVault.tempDirectory, `removed-${suffix}.archive`);
  const encryptedTempPath = `${openedVault.vaultPath}.tmp-${suffix}`;
  let updatedHandle;
  let originalHandle;
  let encryptedHandle;

  try {
    updatedHandle = await fsp.open(updatedArchivePath, 'wx');
    await writeBuffer(updatedHandle, Buffer.concat([ARCHIVE_MAGIC, uint32(nextCount)]));
    originalHandle = await fsp.open(openedVault.tempArchivePath, 'r');
    let copiedBytes = 0;
    const totalBytes = retainedEntries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of retainedEntries) {
      const entryHeader = Buffer.from(JSON.stringify({ name: entry.name, size: entry.size, mtimeMs: entry.mtimeMs }), 'utf8');
      await writeBuffer(updatedHandle, Buffer.concat([uint32(entryHeader.length), entryHeader]));
      let position = entry.dataOffset;
      let remaining = entry.size;
      while (remaining > 0) {
        const length = Math.min(IO_CHUNK_BYTES, remaining);
        await writeBuffer(updatedHandle, await readExactly(originalHandle, length, position));
        position += length;
        remaining -= length;
        copiedBytes += length;
        reportProgress(onProgress, 'removing', copiedBytes, totalBytes);
      }
    }
    await updatedHandle.sync();
    await updatedHandle.close();
    updatedHandle = undefined;
    await originalHandle.close();
    originalHandle = undefined;

    const updatedStat = await fsp.stat(updatedArchivePath);
    const newIv = crypto.randomBytes(12);
    const nextHeader = {
      ...openedVault.header,
      iv: newIv.toString('base64'),
      fileCount: nextCount,
      totalBytes,
      updatedAt: new Date().toISOString()
    };
    const nextHeaderBytes = Buffer.from(JSON.stringify(nextHeader), 'utf8');
    const prefix = Buffer.concat([OUTER_MAGIC, uint32(nextHeaderBytes.length), nextHeaderBytes]);
    const cipher = crypto.createCipheriv('aes-256-gcm', openedVault.key, newIv);
    cipher.setAAD(prefix);
    encryptedHandle = await fsp.open(encryptedTempPath, 'wx');
    await writeBuffer(encryptedHandle, prefix);
    let encryptedBytes = 0;
    const updatedStream = fs.createReadStream(updatedArchivePath, { highWaterMark: IO_CHUNK_BYTES });
    for await (const chunk of updatedStream) {
      await writeBuffer(encryptedHandle, cipher.update(chunk));
      encryptedBytes += chunk.length;
      reportProgress(onProgress, 'removing', encryptedBytes, updatedStat.size);
    }
    await writeBuffer(encryptedHandle, cipher.final());
    await writeBuffer(encryptedHandle, cipher.getAuthTag());
    await encryptedHandle.sync();
    await encryptedHandle.close();
    encryptedHandle = undefined;

    const beforeReplace = await fsp.stat(openedVault.vaultPath);
    if (!sameFileState(beforeReplace, openedVault.vaultStat)) {
      throw new VaultError('VAULT_CHANGED', '保险箱文件已被其他程序修改，请关闭后重新打开');
    }
    const archiveBackup = path.join(openedVault.tempDirectory, `previous-${suffix}.archive`);
    await fsp.rename(openedVault.tempArchivePath, archiveBackup);
    try {
      await fsp.rename(updatedArchivePath, openedVault.tempArchivePath);
    } catch (error) {
      await fsp.rename(archiveBackup, openedVault.tempArchivePath).catch(() => {});
      throw error;
    }

    const vaultBackup = `${openedVault.vaultPath}.backup-${suffix}`;
    await fsp.rename(openedVault.vaultPath, vaultBackup);
    try {
      await fsp.rename(encryptedTempPath, openedVault.vaultPath);
    } catch (error) {
      await fsp.rename(vaultBackup, openedVault.vaultPath).catch(() => {});
      await fsp.rename(openedVault.tempArchivePath, updatedArchivePath).catch(() => {});
      await fsp.rename(archiveBackup, openedVault.tempArchivePath).catch(() => {});
      throw error;
    }

    openedVault.entries = await readArchiveIndex(openedVault.tempArchivePath, nextCount);
    openedVault.fileCount = nextCount;
    openedVault.header = nextHeader;
    const finalStat = await fsp.stat(openedVault.vaultPath);
    openedVault.vaultStat = { size: finalStat.size, mtimeMs: finalStat.mtimeMs, dev: finalStat.dev, ino: finalStat.ino };
    await fsp.rm(vaultBackup, { force: true }).catch(() => {});
    await fsp.rm(archiveBackup, { force: true }).catch(() => {});
    reportProgress(onProgress, 'ready', 1, 1);
    return {
      removedEntry: { id: removedEntry.id, name: removedEntry.name, size: removedEntry.size, mtimeMs: removedEntry.mtimeMs },
      savedPath,
      entries: openedVault.entries
    };
  } finally {
    if (updatedHandle) await updatedHandle.close().catch(() => {});
    if (originalHandle) await originalHandle.close().catch(() => {});
    if (encryptedHandle) await encryptedHandle.close().catch(() => {});
    await fsp.rm(updatedArchivePath, { force: true }).catch(() => {});
    await fsp.rm(encryptedTempPath, { force: true }).catch(() => {});
  }
}

function detectImageMime(buffer) {
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  if (buffer.length >= 4 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0) return 'image/x-icon';
  return null;
}

async function readOpenedVaultImage(openedVault, entryIndex, maxBytes = 20 * 1024 * 1024) {
  if (!openedVault || !Buffer.isBuffer(openedVault.key)) {
    throw new VaultError('SESSION_EXPIRED', '保险箱已自动锁定，请重新输入密码');
  }
  const entry = openedVault.entries.find((item) => item.id === entryIndex);
  if (!entry) throw new VaultError('ENTRY_NOT_FOUND', '找不到保险箱中的这个文件');
  if (entry.size > maxBytes) throw new VaultError('PREVIEW_TOO_LARGE', '图片超过 20 MB，请保存后查看');
  const handle = await fsp.open(openedVault.tempArchivePath, 'r');
  try {
    const data = await readExactly(handle, entry.size, entry.dataOffset);
    const mimeType = detectImageMime(data);
    if (!mimeType) throw new VaultError('PREVIEW_UNSUPPORTED', '该文件不是支持预览的图片格式');
    return { name: entry.name, mimeType, data: data.toString('base64') };
  } finally {
    await handle.close();
  }
}

async function restoreOpenedVault({ openedVault, destination, selectedIndexes, onProgress }) {
  if (!openedVault || typeof openedVault.tempArchivePath !== 'string') {
    throw new VaultError('SESSION_EXPIRED', '保险箱会话已失效，请重新输入密码');
  }
  const resolvedDestination = path.resolve(destination);
  await fsp.mkdir(resolvedDestination, { recursive: true });
  const restoredPaths = await restoreArchive(
    openedVault.tempArchivePath,
    resolvedDestination,
    openedVault.fileCount,
    onProgress,
    selectedIndexes
  );
  reportProgress(onProgress, 'complete', 1, 1);
  return { destination: resolvedDestination, restoredPaths, fileCount: restoredPaths.length };
}

async function decryptVault({ vaultPath, destination, password, onProgress }) {
  const openedVault = await openVault({ vaultPath, password, onProgress });
  try {
    return await restoreOpenedVault({ openedVault, destination, selectedIndexes: null, onProgress });
  } finally {
    await closeVault(openedVault);
  }
}

module.exports = {
  addFilesToOpenedVault,
  VaultError,
  closeVault,
  decryptVault,
  encryptFiles,
  inspectVault,
  openVault,
  readOpenedVaultImage,
  removeEntryFromOpenedVault,
  restoreOpenedVault,
  constants: { OUTER_MAGIC, ARCHIVE_MAGIC, FORMAT_VERSION, TAG_BYTES }
};
