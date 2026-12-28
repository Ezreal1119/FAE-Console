import { now } from './accounts.mjs';
import { RequestError } from './store.mjs';

const folderNameMax = 100;
const fileNameMax = 255;
const folderDepthMax = 20;
const batchLimit = 12;
const expiry = 24 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalidName = /[\x00-\x1f\x7f/\\]/;

function recordId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new RequestError(400, '记录编号无效。');
  return id;
}

function optionalFolderId(value) {
  if (value == null || value === '' || value === 'root') return null;
  return recordId(value);
}

function ensurePersonalFolders(db) {
  if (!Array.isArray(db.personalFolders)) db.personalFolders = [];
  if (!Number.isSafeInteger(db.seq?.personalFolder) || db.seq.personalFolder < 1) {
    db.seq ??= {};
    db.seq.personalFolder = db.personalFolders.reduce((max, row) => Number.isSafeInteger(row?.id) ? Math.max(max, row.id) : max, 0) + 1;
  }
  return db.personalFolders;
}

function validEntryName(value, max, label) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > max || invalidName.test(name) || name === '.' || name === '..') {
    throw new RequestError(400, label + '名称无效。');
  }
  return name;
}

function ownedFolders(db, user) {
  return ensurePersonalFolders(db).filter(folder => folder.owner_id === user.id);
}

function ownedFiles(db, user) {
  return db.attachments.filter(file => file.kind === 'personal' && file.state === 'bound' && file.uploaded_by === user.id);
}

function findOwnedFolder(db, user, folderId) {
  if (folderId == null) return null;
  const folder = ownedFolders(db, user).find(row => row.id === folderId);
  if (!folder) throw new RequestError(404, '未找到这个文件夹。');
  return folder;
}

function folderDepth(db, user, folderId) {
  let depth = 0;
  let current = folderId;
  const seen = new Set();
  while (current != null) {
    if (seen.has(current)) throw new RequestError(400, '文件夹层级无效。');
    seen.add(current);
    const folder = findOwnedFolder(db, user, current);
    current = folder.parent_id ?? null;
    depth += 1;
    if (depth > folderDepthMax) throw new RequestError(400, '文件夹最多嵌套 20 层。');
  }
  return depth;
}

function descendantIds(db, user, folderId) {
  const folders = ownedFolders(db, user);
  const ids = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const folder of folders) {
      if (folder.parent_id != null && ids.has(folder.parent_id) && !ids.has(folder.id)) {
        ids.add(folder.id);
        grew = true;
      }
    }
  }
  return ids;
}

function siblingFolderNameTaken(db, user, parentId, name, exceptId = null) {
  return ownedFolders(db, user).some(folder =>
    (folder.parent_id ?? null) === parentId && folder.name === name && folder.id !== exceptId);
}

function siblingFileNameTaken(db, user, folderId, name, exceptId = null) {
  return ownedFiles(db, user).some(file =>
    (file.folder_id ?? null) === folderId && file.name === name && file.id !== exceptId);
}

function breadcrumbs(db, user, folderId) {
  const trail = [];
  let current = folderId;
  const seen = new Set();
  while (current != null) {
    if (seen.has(current)) break;
    seen.add(current);
    const folder = findOwnedFolder(db, user, current);
    trail.unshift({ id: folder.id, name: folder.name });
    current = folder.parent_id ?? null;
  }
  return trail;
}

function folderPath(db, user, folder) {
  return breadcrumbs(db, user, folder.id).map(item => item.name).join(' / ');
}

function publicFolder(db, user, folder) {
  const childFolders = ownedFolders(db, user).filter(row => (row.parent_id ?? null) === folder.id).length;
  const childFiles = ownedFiles(db, user).filter(file => (file.folder_id ?? null) === folder.id).length;
  return {
    id: folder.id,
    name: folder.name,
    parent_id: folder.parent_id ?? null,
    updated_at: folder.updated_at ?? folder.created_at ?? null,
    item_count: childFolders + childFiles
  };
}

function publicFile(file) {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    folder_id: file.folder_id ?? null,
    created_at: file.created_at ?? null
  };
}

function listing(db, user, folderId) {
  findOwnedFolder(db, user, folderId);
  const folders = ownedFolders(db, user)
    .filter(folder => (folder.parent_id ?? null) === folderId)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map(folder => publicFolder(db, user, folder));
  const files = ownedFiles(db, user)
    .filter(file => (file.folder_id ?? null) === folderId)
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'))
    .map(publicFile);
  const foldersTree = ownedFolders(db, user)
    .map(folder => ({
      id: folder.id,
      parent_id: folder.parent_id ?? null,
      name: folder.name,
      path: folderPath(db, user, folder)
    }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  return {
    folder_id: folderId,
    breadcrumbs: breadcrumbs(db, user, folderId),
    folders,
    files,
    folders_tree: foldersTree
  };
}

function bindPersonalFiles(db, user, folderId, files) {
  if (!Array.isArray(files) || !files.length) throw new RequestError(400, '请至少选择一个文件。');
  if (files.length > batchLimit) throw new RequestError(400, '每次最多添加 12 个文件。');
  findOwnedFolder(db, user, folderId);
  const uploaded = new Map(db.attachments.map(row => [row.id, row]));
  const ids = new Set();
  const names = new Set();
  for (const item of files) {
    const { id } = item ?? {};
    const name = validEntryName(item?.name, fileNameMax, '文件');
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id)) {
      throw new RequestError(400, '文件名称或编号无效。');
    }
    if (names.has(name) || siblingFileNameTaken(db, user, folderId, name)) {
      throw new RequestError(409, '当前文件夹已有同名文件：' + name);
    }
    ids.add(id);
    names.add(name);
    const file = uploaded.get(id);
    if (file?.kind === 'personal' && file.uploaded_by === user.id) {
      if (file.state === 'bound' && (file.folder_id ?? null) === folderId && file.name === name) continue;
      if (file.state === 'pending' && file.created_at > Date.now() - expiry) {
        Object.assign(file, { state: 'bound', folder_id: folderId, name });
        continue;
      }
    }
    throw new RequestError(400, '文件已过期或不可用，请重新选择并上传。');
  }
}

export function openPersonalFiles(store, { cleanupAttachments } = {}) {
  return {
    list(user, params = {}) {
      const folderId = optionalFolderId(params.folder_id);
      return listing(store.read(), user, folderId);
    },

    createFolder(user, { name, parent_id } = {}) {
      const folderName = validEntryName(name, folderNameMax, '文件夹');
      const parentId = optionalFolderId(parent_id);
      const folder = store.update(db => {
        findOwnedFolder(db, user, parentId);
        if (folderDepth(db, user, parentId) >= folderDepthMax) {
          throw new RequestError(400, '文件夹最多嵌套 20 层。');
        }
        if (siblingFolderNameTaken(db, user, parentId, folderName)) {
          throw new RequestError(409, '当前目录已有同名文件夹。');
        }
        const folders = ensurePersonalFolders(db);
        const row = {
          id: db.seq.personalFolder++,
          owner_id: user.id,
          parent_id: parentId,
          name: folderName,
          created_at: now(),
          updated_at: now()
        };
        folders.push(row);
        return row;
      });
      return listing(store.read(), user, parentId);
    },

    renameFolder(user, { id, name } = {}) {
      const folderId = recordId(id);
      const folderName = validEntryName(name, folderNameMax, '文件夹');
      const parentId = store.update(db => {
        const folder = findOwnedFolder(db, user, folderId);
        if (siblingFolderNameTaken(db, user, folder.parent_id ?? null, folderName, folder.id)) {
          throw new RequestError(409, '当前目录已有同名文件夹。');
        }
        folder.name = folderName;
        folder.updated_at = now();
        return folder.parent_id ?? null;
      });
      return listing(store.read(), user, parentId);
    },

    moveFolder(user, { id, parent_id } = {}) {
      const folderId = recordId(id);
      const parentId = optionalFolderId(parent_id);
      const currentParent = store.update(db => {
        const folder = findOwnedFolder(db, user, folderId);
        findOwnedFolder(db, user, parentId);
        if (parentId === folder.id || (parentId != null && descendantIds(db, user, folder.id).has(parentId))) {
          throw new RequestError(400, '不能把文件夹移动到自身或其子文件夹中。');
        }
        const nextDepth = folderDepth(db, user, parentId) + 1;
        const subtreeDepth = Math.max(...[...descendantIds(db, user, folder.id)].map(childId => folderDepth(db, user, childId))) -
          folderDepth(db, user, folder.id) + 1;
        if (nextDepth + subtreeDepth - 1 > folderDepthMax) {
          throw new RequestError(400, '文件夹最多嵌套 20 层。');
        }
        if ((folder.parent_id ?? null) !== parentId && siblingFolderNameTaken(db, user, parentId, folder.name)) {
          throw new RequestError(409, '目标目录已有同名文件夹。');
        }
        const previous = folder.parent_id ?? null;
        folder.parent_id = parentId;
        folder.updated_at = now();
        return previous;
      });
      return listing(store.read(), user, currentParent);
    },

    deleteFolder(user, { id } = {}) {
      const folderId = recordId(id);
      const parentId = store.update(db => {
        const folder = findOwnedFolder(db, user, folderId);
        const ids = descendantIds(db, user, folder.id);
        db.personalFolders = ensurePersonalFolders(db).filter(row => !(row.owner_id === user.id && ids.has(row.id)));
        for (const file of db.attachments) {
          if (file.kind === 'personal' && file.uploaded_by === user.id && file.state === 'bound' && ids.has(file.folder_id)) {
            file.state = 'deleting';
          }
        }
        return folder.parent_id ?? null;
      });
      void cleanupAttachments?.();
      return listing(store.read(), user, parentId);
    },

    addFiles(user, { folder_id, files } = {}) {
      const folderId = optionalFolderId(folder_id);
      store.update(db => bindPersonalFiles(db, user, folderId, files));
      return listing(store.read(), user, folderId);
    },

    renameFile(user, { id, name } = {}) {
      if (typeof id !== 'string' || !uuid.test(id)) throw new RequestError(400, '文件编号无效。');
      const fileName = validEntryName(name, fileNameMax, '文件');
      const folderId = store.update(db => {
        const file = ownedFiles(db, user).find(row => row.id === id);
        if (!file) throw new RequestError(404, '未找到这份文件。');
        const currentFolder = file.folder_id ?? null;
        if (siblingFileNameTaken(db, user, currentFolder, fileName, file.id)) {
          throw new RequestError(409, '当前文件夹已有同名文件。');
        }
        file.name = fileName;
        return currentFolder;
      });
      return listing(store.read(), user, folderId);
    },

    moveFile(user, { id, folder_id } = {}) {
      if (typeof id !== 'string' || !uuid.test(id)) throw new RequestError(400, '文件编号无效。');
      const folderId = optionalFolderId(folder_id);
      const previous = store.update(db => {
        const file = ownedFiles(db, user).find(row => row.id === id);
        if (!file) throw new RequestError(404, '未找到这份文件。');
        findOwnedFolder(db, user, folderId);
        const currentFolder = file.folder_id ?? null;
        if (currentFolder !== folderId && siblingFileNameTaken(db, user, folderId, file.name)) {
          throw new RequestError(409, '目标文件夹已有同名文件。');
        }
        file.folder_id = folderId;
        return currentFolder;
      });
      return listing(store.read(), user, previous);
    },

    deleteFile(user, { id } = {}) {
      if (typeof id !== 'string' || !uuid.test(id)) throw new RequestError(400, '文件编号无效。');
      const folderId = store.update(db => {
        const file = db.attachments.find(row => row.id === id && row.kind === 'personal' &&
          row.state === 'bound' && row.uploaded_by === user.id);
        if (!file) throw new RequestError(404, '未找到这份文件。');
        file.state = 'deleting';
        return file.folder_id ?? null;
      });
      void cleanupAttachments?.();
      return listing(store.read(), user, folderId);
    },

    fileForDownload(user, fileId) {
      if (typeof fileId !== 'string' || !uuid.test(fileId)) throw new RequestError(400, '文件编号无效。');
      const file = ownedFiles(store.read(), user).find(row => row.id === fileId);
      if (!file) throw new RequestError(404, '未找到这份文件。');
      return file;
    }
  };
}
