'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  addFilesToOpenedVault,
  closeVault,
  decryptVault,
  encryptFiles,
  inspectVault,
  openVault,
  readOpenedVaultImage,
  removeEntryFromOpenedVault,
  restoreOpenedVault
} = require('../src/vault');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-vault-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const inputA = path.join(root, 'input-a');
  const inputB = path.join(root, 'input-b');
  const output = path.join(root, 'output');
  await Promise.all([fs.mkdir(inputA), fs.mkdir(inputB), fs.mkdir(output)]);
  const first = path.join(inputA, '记录.txt');
  const second = path.join(inputB, '记录.txt');
  await fs.writeFile(first, '第一份重要内容\n');
  await fs.writeFile(second, Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251)));
  return { root, output, first, second, vault: path.join(root, 'secure.fva') };
}

test('encrypts multiple files and restores their original content', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first, data.second], outputPath: data.vault, password: 'correct horse battery staple' });
  const inspected = await inspectVault(data.vault);
  assert.equal(inspected.header.fileCount, 2);
  assert.equal(inspected.header.cipher, 'aes-256-gcm');

  const result = await decryptVault({ vaultPath: data.vault, destination: data.output, password: 'correct horse battery staple' });
  assert.equal(result.fileCount, 2);
  assert.deepEqual(await fs.readFile(result.restoredPaths[0]), await fs.readFile(data.first));
  assert.deepEqual(await fs.readFile(result.restoredPaths[1]), await fs.readFile(data.second));
  assert.notEqual(path.basename(result.restoredPaths[0]), path.basename(result.restoredPaths[1]));
});

test('wrong password releases no restored files', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'the right password' });
  await assert.rejects(
    decryptVault({ vaultPath: data.vault, destination: data.output, password: 'the wrong password' }),
    (error) => error.code === 'AUTH_FAILED'
  );
  assert.deepEqual(await fs.readdir(data.output), []);
});

test('detects a modified encrypted payload', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'tamper resistant password' });
  const info = await inspectVault(data.vault);
  const handle = await fs.open(data.vault, 'r+');
  const position = info.prefixLength + 5;
  const byte = Buffer.alloc(1);
  await handle.read(byte, 0, 1, position);
  byte[0] ^= 0xff;
  await handle.write(byte, 0, 1, position);
  await handle.close();

  await assert.rejects(
    decryptVault({ vaultPath: data.vault, destination: data.output, password: 'tamper resistant password' }),
    (error) => error.code === 'AUTH_FAILED'
  );
  assert.deepEqual(await fs.readdir(data.output), []);
});

test('rejects directories before creating an encrypted output', async (t) => {
  const data = await fixture(t);
  await assert.rejects(
    encryptFiles({ inputPaths: [path.dirname(data.first)], outputPath: data.vault, password: 'directory password' }),
    (error) => error.code === 'NOT_A_FILE'
  );
  await assert.rejects(fs.access(data.vault));
});

test('lists authenticated entries and restores only the selected file', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first, data.second], outputPath: data.vault, password: 'list and select password' });
  const openedVault = await openVault({ vaultPath: data.vault, password: 'list and select password' });
  try {
    assert.deepEqual(openedVault.entries.map((entry) => entry.name), ['记录.txt', '记录 (2).txt']);
    assert.equal(openedVault.entries[1].size, (await fs.stat(data.second)).size);
    const result = await restoreOpenedVault({
      openedVault,
      destination: data.output,
      selectedIndexes: [1]
    });
    assert.equal(result.fileCount, 1);
    assert.equal(path.basename(result.restoredPaths[0]), '记录 (2).txt');
    assert.deepEqual(await fs.readFile(result.restoredPaths[0]), await fs.readFile(data.second));
    assert.deepEqual(await fs.readdir(data.output), ['记录 (2).txt']);
  } finally {
    await closeVault(openedVault);
  }
});

test('deletes source files only after the encrypted vault is complete', async (t) => {
  const data = await fixture(t);
  const original = await fs.readFile(data.first);
  const encrypted = await encryptFiles({
    inputPaths: [data.first],
    outputPath: data.vault,
    password: 'destroy after encryption password',
    destroySource: true
  });
  assert.equal(encrypted.sourceDeletion.deletedPaths.length, 1);
  assert.equal(encrypted.sourceDeletion.failed.length, 0);
  await assert.rejects(fs.access(data.first));
  const restored = await decryptVault({
    vaultPath: data.vault,
    destination: data.output,
    password: 'destroy after encryption password'
  });
  assert.deepEqual(await fs.readFile(restored.restoredPaths[0]), original);
});

test('adds files to an open vault and previews authenticated images', async (t) => {
  const data = await fixture(t);
  const imagePath = path.join(data.root, '预览.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XcE7WQAAAABJRU5ErkJggg==',
    'base64'
  );
  await fs.writeFile(imagePath, png);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'add files password' });
  const before = await inspectVault(data.vault);
  const openedVault = await openVault({ vaultPath: data.vault, password: 'add files password' });
  const retainedKey = openedVault.key;
  try {
    const updated = await addFilesToOpenedVault({ openedVault, inputPaths: [imagePath] });
    assert.equal(updated.addedCount, 1);
    assert.equal(updated.entries.length, 2);
    const preview = await readOpenedVaultImage(openedVault, 1);
    assert.equal(preview.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(preview.data, 'base64'), png);
    const after = await inspectVault(data.vault);
    assert.notEqual(after.header.iv, before.header.iv);
    assert.equal(after.header.fileCount, 2);
  } finally {
    await closeVault(openedVault);
  }
  assert.ok(retainedKey.every((byte) => byte === 0));

  const reopened = await openVault({ vaultPath: data.vault, password: 'add files password' });
  try {
    assert.deepEqual(reopened.entries.map((entry) => entry.name), ['记录.txt', '预览.png']);
    const restored = await restoreOpenedVault({
      openedVault: reopened,
      destination: data.output,
      selectedIndexes: [1]
    });
    assert.deepEqual(await fs.readFile(restored.restoredPaths[0]), png);
  } finally {
    await closeVault(reopened);
  }
});

test('destroys source files after adding them to an open vault', async (t) => {
  const data = await fixture(t);
  const original = await fs.readFile(data.second);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'move into open vault password' });
  const openedVault = await openVault({ vaultPath: data.vault, password: 'move into open vault password' });
  try {
    const updated = await addFilesToOpenedVault({ openedVault, inputPaths: [data.second] });
    assert.equal(updated.addedCount, 1);
    assert.deepEqual(updated.sourceDeletion.deletedPaths, [data.second]);
    assert.deepEqual(updated.sourceDeletion.failed, []);
    await assert.rejects(fs.access(data.second));
    const restored = await restoreOpenedVault({
      openedVault,
      destination: data.output,
      selectedIndexes: [1]
    });
    assert.deepEqual(await fs.readFile(restored.restoredPaths[0]), original);
  } finally {
    await closeVault(openedVault);
  }
});

test('rejects previewing a non-image entry', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'non image password' });
  const openedVault = await openVault({ vaultPath: data.vault, password: 'non image password' });
  try {
    await assert.rejects(
      readOpenedVaultImage(openedVault, 0),
      (error) => error.code === 'PREVIEW_UNSUPPORTED'
    );
  } finally {
    await closeVault(openedVault);
  }
});

test('saves one entry as a standalone file and removes it from the vault', async (t) => {
  const data = await fixture(t);
  const standalone = path.join(data.root, 'moved-out.txt');
  const original = await fs.readFile(data.first);
  await encryptFiles({ inputPaths: [data.first, data.second], outputPath: data.vault, password: 'move one file password' });
  const openedVault = await openVault({ vaultPath: data.vault, password: 'move one file password' });
  try {
    const result = await removeEntryFromOpenedVault({
      openedVault,
      entryIndex: 0,
      outputPath: standalone
    });
    assert.equal(result.removedEntry.name, '记录.txt');
    assert.equal(result.savedPath, standalone);
    assert.deepEqual(await fs.readFile(standalone), original);
    assert.deepEqual(result.entries.map((entry) => entry.name), ['记录 (2).txt']);
  } finally {
    await closeVault(openedVault);
  }

  const inspected = await inspectVault(data.vault);
  assert.equal(inspected.header.fileCount, 1);
  const reopened = await openVault({ vaultPath: data.vault, password: 'move one file password' });
  try {
    assert.deepEqual(reopened.entries.map((entry) => entry.name), ['记录 (2).txt']);
    const restored = await restoreOpenedVault({ openedVault: reopened, destination: data.output, selectedIndexes: [0] });
    assert.deepEqual(await fs.readFile(restored.restoredPaths[0]), await fs.readFile(data.second));
  } finally {
    await closeVault(reopened);
  }
});

test('destroys the last entry while keeping an empty vault reusable', async (t) => {
  const data = await fixture(t);
  await encryptFiles({ inputPaths: [data.first], outputPath: data.vault, password: 'empty reusable vault password' });
  const openedVault = await openVault({ vaultPath: data.vault, password: 'empty reusable vault password' });
  try {
    const removed = await removeEntryFromOpenedVault({ openedVault, entryIndex: 0 });
    assert.equal(removed.savedPath, null);
    assert.deepEqual(removed.entries, []);
  } finally {
    await closeVault(openedVault);
  }

  const emptyInfo = await inspectVault(data.vault);
  assert.equal(emptyInfo.header.fileCount, 0);
  const reopened = await openVault({ vaultPath: data.vault, password: 'empty reusable vault password' });
  try {
    assert.deepEqual(reopened.entries, []);
    const added = await addFilesToOpenedVault({ openedVault: reopened, inputPaths: [data.second] });
    assert.deepEqual(added.entries.map((entry) => entry.name), ['记录.txt']);
  } finally {
    await closeVault(reopened);
  }

  const finalVault = await openVault({ vaultPath: data.vault, password: 'empty reusable vault password' });
  try {
    assert.deepEqual(finalVault.entries.map((entry) => entry.name), ['记录.txt']);
  } finally {
    await closeVault(finalVault);
  }
});
