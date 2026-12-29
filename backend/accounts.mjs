import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { RequestError } from './store.mjs';
import { memberImportErrors } from './member-import.mjs';

export const sessionSeconds = 30 * 86400;
export const PERMISSIONS = [
  'manage_config',
  'manage_demands',
  'create_project_demands',
  'delete_demands',
  'manage_projects',
  'delete_projects',
  'manage_tasks',
  'delete_tasks',
  'approve_workflows',
  'auto_approve',
  'manage_people',
  'view_overview'
];
const permissionSet = new Set(PERMISSIONS);
const legacyAdminPermissions = ['manage_config', 'manage_demands', 'manage_projects', 'manage_tasks', 'manage_people'];
const legacyApproverPermissions = PERMISSIONS.filter(permission =>
  legacyAdminPermissions.includes(permission) || permission === 'approve_workflows' || permission === 'auto_approve');

export const isAdmin = user => user?.role === '管理员';
export const isPrimaryAdmin = user => isAdmin(user) && user?.primary_admin === true;
export function userPermissions(user) {
  if (!user) return [];
  if (isPrimaryAdmin(user)) return [...PERMISSIONS];
  if (Array.isArray(user.permissions)) return PERMISSIONS.filter(item => user.permissions.includes(item));
  return isAdmin(user) ? [...legacyAdminPermissions] : [];
}
export const hasPermission = (user, permission) => {
  if (!user) return false;
  if (isPrimaryAdmin(user)) return true;
  if (Array.isArray(user.permissions)) return user.permissions.includes(permission);
  return isAdmin(user) && legacyAdminPermissions.includes(permission);
};
export const hasAnyPermission = (user, permissions = PERMISSIONS) =>
  permissions.some(permission => hasPermission(user, permission));

export const canManageConfig = user => hasPermission(user, 'manage_config');
export const canManageDemands = user => hasPermission(user, 'manage_demands');
export const canCreateProjectDemands = user => hasPermission(user, 'create_project_demands');
export const canDeleteDemands = user => hasPermission(user, 'delete_demands');
export const canManageProjects = user => hasPermission(user, 'manage_projects');
export const canDeleteProjects = user => hasPermission(user, 'delete_projects');
export const canManageTasks = user => hasPermission(user, 'manage_tasks');
export const canDeleteTasks = user => hasPermission(user, 'delete_tasks');
export const canApproveWorkflows = user => hasPermission(user, 'approve_workflows');
export const canAutoApprove = user => hasPermission(user, 'auto_approve');
export const canManagePeople = user => hasPermission(user, 'manage_people');
export const canViewOverview = user => hasPermission(user, 'view_overview');
export const isDemandApprover = user => canApproveWorkflows(user);
export const now = () => new Date().toISOString();
const cryptoOptions = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const derivePassword = promisify(scrypt);
const memberStatuses = new Set(['在职', '开发中', '会议中', '请假', '出差', '调岗', '已离职']);

export function optionalText(value, maximum = 100) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > maximum) throw new RequestError(400, '文本字段格式无效或超出长度限制。');
  return value.trim() || null;
}

function accountName(value) {
  const account = optionalText(value);
  if (!account || /[\\/:*?"<>|\s\x00-\x1f\x7f]/u.test(account)) {
    throw new RequestError(400, '请填写有效的账号，账号不含空格和特殊符号。');
  }
  return account;
}

function requiredName(value) {
  const name = optionalText(value);
  if (!name) throw new RequestError(400, '请填写姓名。');
  return name;
}

function passwordValue(value, minimum = 6) {
  if (typeof value !== 'string' || value.length < minimum || value.length > 256) {
    throw new RequestError(400, '密码长度须在 ' + minimum + ' 到 256 个字符之间。');
  }
  return value;
}

function credentials(password) {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: scryptSync(password, salt, 32, cryptoOptions).toString('hex') };
}

function verify(password, user) {
  const hash = scryptSync(password, user.salt, 32, cryptoOptions);
  return timingSafeEqual(hash, Buffer.from(user.hash, 'hex'));
}

export function publicAutoPlan(user) {
  const config = user?.auto_plan;
  return {
    enabled: config?.enabled === true,
    default_hours: typeof config?.default_hours === 'number' && Number.isFinite(config.default_hours)
      ? config.default_hours
      : null
  };
}

function publicAccount(user) {
  const { id, account, name, role, must_change_pwd, created_at } = user;
  const permissions = userPermissions(user);
  return {
    id, account, name, role, must_change_pwd, created_at,
    is_primary_admin: isPrimaryAdmin(user),
    permissions,
    can_approve_demands: permissions.includes('approve_workflows'),
    auto_plan: publicAutoPlan(user)
  };
}

function addMemberAccount(db, account, name, passwordHash, mustChangePassword = false) {
  if (db.users.some(user => user.account === account)) throw new RequestError(409, '此登录账号已存在。');
  const user = {
    id: db.seq.user++, account, name, role: '成员', permissions: [], ...passwordHash,
    must_change_pwd: mustChangePassword, created_at: now()
  };
  db.users.push(user);
  return user;
}

function profileDetails(fields = {}) {
  return {
    role: optionalText(fields.role), team: optionalText(fields.team),
    status: optionalText(fields.status, 20) || '在职', contact: optionalText(fields.contact, 200),
    duty: optionalText(fields.duty, 10000), remark: optionalText(fields.remark, 10000)
  };
}

function addProfile(db, user, fields = profileDetails()) {
  const profile = {
    id: db.seq.profile++, owner_id: user.id, owner_name: user.name, display_name: user.name,
    emp_no: user.account, ...fields, updated_at: now()
  };
  db.profiles.push(profile);
  return profile;
}

function memberDetails(fields) {
  const name = requiredName(fields.name);
  if (!fields.emp_no) throw new RequestError(400, '请填写工号。');
  return { name, account: accountName(fields.emp_no), details: profileDetails(fields) };
}

function createMember(db, { account, name, details, temporaryPassword, passwordHash }) {
  const user = addMemberAccount(db, account, name, passwordHash, true);
  const profile = addProfile(db, user, details);
  return { user: publicAccount(user), profile, temporaryPassword };
}

function checkImportedAccounts(members, users, errors = []) {
  const existing = new Set(users.map(user => user.account));
  const seen = new Map();
  for (const { account, rowNumber } of members) {
    if (existing.has(account)) errors.push('第 ' + rowNumber + ' 行：工号「' + account + '」已存在。');
    const firstRow = seen.get(account);
    if (firstRow) errors.push('第 ' + rowNumber + ' 行：工号「' + account + '」与第 ' + firstRow + ' 行重复。');
    else seen.set(account, rowNumber);
  }
  if (errors.length) throw memberImportErrors(errors);
}

function sessionKey(token) {
  return createHash('sha256').update(token).digest('hex');
}

function createSession(db, user, guidelinesPending) {
  const token = randomBytes(32).toString('base64url');
  const time = Date.now();
  db.sessions = db.sessions.filter(session => session.expires_at > time);
  db.sessions.push({ id: sessionKey(token), user_id: user.id, expires_at: time + sessionSeconds * 1000,
    guidelines_pending: guidelinesPending });
  return { token, user: { ...publicAccount(user, db), can_switch_user: isPrimaryAdmin(user) }, guidelinesPending };
}

function configureAdmin(store, settings) {
  if (!settings.ADMIN_ACCOUNT || !settings.ADMIN_PASSWORD) {
    throw new Error('启动前请在环境文件设置 ADMIN_ACCOUNT 和 ADMIN_PASSWORD（至少 12 位）。');
  }
  const account = accountName(settings.ADMIN_ACCOUNT);
  const adminCredentials = credentials(passwordValue(settings.ADMIN_PASSWORD, 12));
  const { users, sessions } = store.read();
  const primaryAdmins = users.filter(user => user.primary_admin === true);
  const candidates = primaryAdmins.length ? primaryAdmins : users.filter(isAdmin);
  if (candidates.length > 1) throw new Error('无法唯一确定环境文件对应的超级管理员账号。');
  const [current] = candidates;
  if (users.some(user => user.id !== current?.id && user.account === account)) {
    throw new Error('ADMIN_ACCOUNT 与现有成员账号重复。');
  }
  const name = requiredName(settings.ADMIN_NAME || current?.name || '管理员');

  if (!current || !isPrimaryAdmin(current) || current.account !== account || current.name !== name || current.must_change_pwd !== false ||
      Object.hasOwn(current, 'salt') || Object.hasOwn(current, 'hash') ||
      sessions.some(session => session.user_id === current.id)) {
    store.update(db => {
      if (!current) {
        const user = { id: db.seq.user++, account, name, role: '管理员', primary_admin: true, must_change_pwd: false, created_at: now() };
        db.users.push(user);
        addProfile(db, user);
        return;
      }
      const user = db.users.find(item => item.id === current.id);
      Object.assign(user, { account, name, role: '管理员', primary_admin: true, must_change_pwd: false });
      delete user.salt;
      delete user.hash;
      db.sessions = db.sessions.filter(session => session.user_id !== user.id);

      const profile = db.profiles.find(item => item.owner_id === user.id);
      if (profile && current.account !== account && profile.emp_no === current.account) {
        Object.assign(profile, { emp_no: account, updated_at: now() });
      }
    });
  }
  return adminCredentials;
}

function migrateUserPermissions(store) {
  const { users, profiles } = store.read();
  if (!users.some(user => !isPrimaryAdmin(user) && !Array.isArray(user.permissions))) return;
  const empNoByUser = new Map((profiles ?? []).map(profile => [profile.owner_id, profile.emp_no]));
  store.update(db => {
    for (const user of db.users) {
      if (isPrimaryAdmin(user) || Array.isArray(user.permissions)) continue;
      if (isAdmin(user)) {
        const isLegacyApprover = user.account === '800675' || empNoByUser.get(user.id) === '800675';
        user.permissions = isLegacyApprover ? [...legacyApproverPermissions] : [...legacyAdminPermissions];
      } else {
        user.permissions = [];
      }
    }
  });
}

export function openAccounts(store, settings, { guidelinesEnabled = false } = {}) {
  const adminCredentials = configureAdmin(store, settings);
  migrateUserPermissions(store);
  const dummy = credentials(randomBytes(24).toString('base64url'));
  const registrationEnabled = settings.ALLOW_REGISTRATION !== '0';

  return {
    registrationEnabled,

    signIn({ account, password }) {
      const value = passwordValue(password, 1);
      const user = store.read().users.find(item => item.account === accountName(account));
      const valid = verify(value, user && isPrimaryAdmin(user) ? adminCredentials : user || dummy);
      if (!user || !valid) throw new RequestError(401, '账号或密码不正确。');
      return store.update(db => createSession(db, user, guidelinesEnabled));
    },

    register({ account, name, password }) {
      if (!registrationEnabled) throw new RequestError(403, '当前关闭自助注册，请联系管理员。');
      return store.update(db => {
        const user = addMemberAccount(db, accountName(account), requiredName(name), credentials(passwordValue(password)));
        addProfile(db, user);
        return createSession(db, user, guidelinesEnabled);
      });
    },

    getSession(token) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const id = sessionKey(token);
      const db = store.read();
      const session = db.sessions.find(item => item.id === id && item.expires_at > Date.now());
      const actorUser = session && db.users.find(item => item.id === session.user_id);
      if (!actorUser) return null;
      const targetId = isPrimaryAdmin(actorUser) ? session.impersonated_user_id : null;
      const targetUser = Number.isSafeInteger(targetId)
        ? db.users.find(item => item.id === targetId &&
            !db.profiles.some(person => person.owner_id === item.id && person.status === '已离职'))
        : null;
      const impersonating = Boolean(targetUser && targetUser.id !== actorUser.id);
      const user = impersonating ? targetUser : actorUser;
      return {
        id,
        user,
        actorUser,
        impersonating,
        guidelinesPending: !impersonating && guidelinesEnabled && session.guidelines_pending === true
      };
    },

    me(session) {
      const db = store.read();
      const user = publicAccount(session.user, db);
      if (session.impersonating) {
        user.must_change_pwd = false;
        user.impersonating = {
          actor_id: session.actorUser.id,
          actor_name: session.actorUser.name,
          actor_account: session.actorUser.account
        };
      }
      user.can_switch_user = isPrimaryAdmin(session.actorUser);
      return { user, guidelinesPending: session.guidelinesPending };
    },

    listSwitchUsers(session) {
      if (!isPrimaryAdmin(session.actorUser)) throw new RequestError(403, '仅超级管理员可以切换用户。');
      const db = store.read();
      const profiles = new Map(db.profiles.map(item => [item.owner_id, item]));
      return {
        users: db.users
          .filter(account => profiles.get(account.id)?.status !== '已离职')
          .map(account => {
            const profile = profiles.get(account.id);
            return {
              id: account.id,
              account: account.account,
              name: profile?.display_name || account.name,
              emp_no: profile?.emp_no || account.account,
              team: profile?.team || '',
              duty: profile?.role || '',
              role: isPrimaryAdmin(account) ? '超级管理员' : (userPermissions(account).length ? '已授权成员' : '成员'),
              status: profile?.status || '在职'
            };
          })
      };
    },

    switchUser(session, { userId } = {}) {
      if (!isPrimaryAdmin(session.actorUser)) throw new RequestError(403, '仅超级管理员可以切换用户。');
      const clearing = userId === null || userId === undefined || Number(userId) === session.actorUser.id;
      const targetId = clearing ? null : Number(userId);
      if (!clearing && (!Number.isSafeInteger(targetId) || targetId < 1)) {
        throw new RequestError(400, '请选择有效的目标用户。');
      }
      const nextSession = store.update(db => {
        const current = db.sessions.find(item => item.id === session.id);
        if (!current) throw new RequestError(401, '登录状态已失效，请重新登录。');
        const actor = db.users.find(item => item.id === session.actorUser.id);
        if (!actor || !isPrimaryAdmin(actor)) throw new RequestError(403, '仅超级管理员可以切换用户。');
        if (clearing) {
          delete current.impersonated_user_id;
          return {
            user: { ...publicAccount(actor, db), can_switch_user: true },
            guidelinesPending: guidelinesEnabled && current.guidelines_pending === true
          };
        }
        const target = db.users.find(item => item.id === targetId);
        if (!target) throw new RequestError(404, '未找到目标用户账号。');
        if (db.profiles.some(person => person.owner_id === target.id && person.status === '已离职')) {
          throw new RequestError(400, '已离职人员不支持切换查看。');
        }
        current.impersonated_user_id = target.id;
        return {
          user: {
            ...publicAccount(target, db),
            must_change_pwd: false,
            can_switch_user: true,
            impersonating: {
              actor_id: actor.id,
              actor_name: actor.name,
              actor_account: actor.account
            }
          },
          guidelinesPending: false
        };
      });
      return nextSession;
    },

    acknowledgeGuidelines(session) {
      if (!session.guidelinesPending) return;
      store.update(db => {
        const current = db.sessions.find(item => item.id === session.id);
        current.guidelines_pending = false;
      });
    },

    signOut(session) {
      if (!session) return;
      store.update(db => { db.sessions = db.sessions.filter(item => item.id !== session.id); });
    },

    changePassword(session, { oldPassword, newPassword }, first) {
      if (session.impersonating) throw new RequestError(403, '切换用户视角期间禁止修改对方密码。');
      const user = session.user;
      if (isPrimaryAdmin(user)) throw new RequestError(403, '超级管理员密码由服务器环境文件管理。');
      if (Boolean(user.must_change_pwd) !== first) {
        throw new RequestError(403, first ? '当前账号无需首次改密。' : '请先设置首次登录密码。');
      }
      const nextPassword = passwordValue(newPassword);
      if (first) {
        if (verify(nextPassword, user)) throw new RequestError(400, '新密码不能与临时密码相同。');
      } else if (!verify(passwordValue(oldPassword, 1), user)) {
        throw new RequestError(400, '原密码不正确。');
      }
      store.update(db => {
        const target = db.users.find(item => item.id === user.id);
        Object.assign(target, credentials(nextPassword), { must_change_pwd: false });
        db.sessions = db.sessions.filter(item => item.user_id !== user.id || item.id === session.id);
      });
    },

    list(actor) {
      return {
        accounts: store.read().users.filter(user => !isPrimaryAdmin(user) || user.id === actor.id)
          .map(user => ({ ...publicAccount(user), wecom_userid: user.wecom_userid ?? null }))
      };
    },

    setPermissions(actor, { userId, permissions }) {
      if (!isPrimaryAdmin(actor)) throw new RequestError(403, '仅超级管理员可以调整成员权限。');
      if (!Number.isSafeInteger(userId) || !Array.isArray(permissions)) {
        throw new RequestError(400, '成员编号或权限参数无效。');
      }
      if (permissions.some(item => typeof item !== 'string' || !permissionSet.has(item))) {
        throw new RequestError(400, '包含无效的权限项。');
      }
      const next = PERMISSIONS.filter(item => permissions.includes(item));
      return store.update(db => {
        const user = db.users.find(item => item.id === userId);
        if (!user) throw new RequestError(404, '未找到成员账号。');
        if (isPrimaryAdmin(user)) throw new RequestError(403, '超级管理员的权限由服务器配置管理。');
        user.permissions = next;
        user.role = next.length ? '管理员' : '成员';
        return { user: publicAccount(user) };
      });
    },

    setAdminRole(actor, { userId, grant }) {
      if (!isPrimaryAdmin(actor)) throw new RequestError(403, '仅超级管理员可以调整管理员权限。');
      if (!Number.isSafeInteger(userId) || typeof grant !== 'boolean') {
        throw new RequestError(400, '成员编号或授权操作无效。');
      }
      return this.setPermissions(actor, { userId, permissions: grant ? legacyAdminPermissions : [] });
    },

    setWecomUserId(actor, { userId, wecomUserId }) {
      if (!Number.isSafeInteger(userId) || typeof wecomUserId !== 'string') {
        throw new RequestError(400, '成员编号或企业微信 UserID 无效。');
      }
      const value = optionalText(wecomUserId, 64);
      if (value && !/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(value)) {
        throw new RequestError(400, '请填写有效的企业微信 UserID。');
      }
      return store.update(db => {
        const user = db.users.find(item => item.id === userId);
        if (!user) throw new RequestError(404, '未找到成员账号。');
        if (isPrimaryAdmin(user) && !isPrimaryAdmin(actor)) {
          throw new RequestError(403, '仅超级管理员可以修改自己的企微绑定。');
        }
        if (value && db.users.some(item => item.id !== user.id && item.wecom_userid?.toLowerCase() === value.toLowerCase())) {
          throw new RequestError(409, '此企业微信 UserID 已绑定其他账号。');
        }
        if (value) user.wecom_userid = value;
        else delete user.wecom_userid;
        return { wecomUserId: value };
      });
    },

    addMember(fields) {
      const temporaryPassword = randomBytes(12).toString('base64url');
      const member = memberDetails(fields);
      return store.update(db => createMember(db, {
        ...member, temporaryPassword, passwordHash: credentials(temporaryPassword)
      }));
    },

    async prepareMemberImport(rows) {
      const members = [];
      const errors = [];
      for (const { rowNumber, fields } of rows) {
        try {
          const member = memberDetails(fields);
          if (!memberStatuses.has(member.details.status)) throw new RequestError(400, '状态无效，请使用模板里的值。');
          members.push({ rowNumber, ...member });
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          errors.push('第 ' + rowNumber + ' 行：' + error.message);
        }
      }
      checkImportedAccounts(members, store.read().users, errors);
      for (const member of members) {
        member.temporaryPassword = randomBytes(12).toString('base64url');
        const salt = randomBytes(16).toString('hex');
        const hash = await derivePassword(member.temporaryPassword, salt, 32, cryptoOptions);
        member.passwordHash = { salt, hash: hash.toString('hex') };
      }
      return members;
    },

    importMembers(members) {
      return store.update(db => {
        checkImportedAccounts(members, db.users);
        return members.map(member => createMember(db, member));
      });
    },

    resetMember(actor, { userId, account, name, password, resetPassword }) {
      return store.update(db => {
        const user = memberAccount(db, userId, actor);
        const nextAccount = accountName(account ?? user.account);
        if (db.users.some(item => item.id !== user.id && item.account === nextAccount)) throw new RequestError(409, '此登录账号已存在。');
        user.account = nextAccount;
        if (name != null) user.name = requiredName(name);
        const temporaryPassword = !password && resetPassword === true ? randomBytes(12).toString('base64url') : null;
        if (password || temporaryPassword) {
          Object.assign(user, credentials(passwordValue(password || temporaryPassword)), { must_change_pwd: Boolean(temporaryPassword) });
          db.sessions = db.sessions.filter(item => item.user_id !== user.id);
        }
        const profile = db.profiles.find(item => item.owner_id === user.id);
        if (profile) Object.assign(profile, { emp_no: user.account, display_name: user.name, owner_name: user.name, updated_at: now() });
        return { user: publicAccount(user), temporaryPassword };
      });
    },

    deleteMember(actor, userId) {
      store.update(db => {
        const user = memberAccount(db, userId, actor);
        db.users = db.users.filter(item => item.id !== user.id);
        db.profiles = db.profiles.filter(item => item.owner_id !== user.id);
        db.sessions = db.sessions.filter(item => item.user_id !== user.id);
        db.personalFolders = (db.personalFolders ?? []).filter(folder => folder.owner_id !== user.id);
        const revokedAt = now();
        for (const token of db.openApiTokens ?? []) {
          if (token.user_id === user.id && !token.revoked_at) token.revoked_at = revokedAt;
        }
        for (const file of db.attachments) {
          if (file.kind === 'personal' && file.uploaded_by === user.id && file.state !== 'deleting') file.state = 'deleting';
        }
        for (const item of db.sessions) {
          if (item.impersonated_user_id === user.id) delete item.impersonated_user_id;
        }
      });
    }
  };
}

function memberAccount(db, userId, actor = null) {
  const user = db.users.find(item => item.id === Number(userId));
  if (!user) throw new RequestError(404, '未找到成员账号。');
  if (isPrimaryAdmin(user)) throw new RequestError(403, '超级管理员账号不支持此操作。');
  if (userPermissions(user).length && !isPrimaryAdmin(actor)) {
    throw new RequestError(403, '仅超级管理员可以操作已授权账号。');
  }
  return user;
}
