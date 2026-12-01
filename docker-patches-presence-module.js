"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.presenceModule = void 0;
const fp = require("fastify-plugin");
const core_utils_1 = require("@activepieces/core-utils");
const shared_1 = require("@activepieces/shared");
const user_service_1 = require("../../../user/user-service");
const websockets_service_1 = require("../../websockets.service");
const collaborative_resource_1 = require("../collaborative-resource");
const presence_service_1 = require("./presence.service");

// Fallbacks for custom Anticeil realtime websocket events that may not exist in base image's @activepieces/shared
const MOVE_CURSOR_EVENT = (shared_1.WebsocketServerEvent && shared_1.WebsocketServerEvent.MOVE_CURSOR) || 'MOVE_CURSOR';
const CURSOR_UPDATED_EVENT = (shared_1.WebsocketClientEvent && shared_1.WebsocketClientEvent.CURSOR_UPDATED) || 'CURSOR_UPDATED';
const FLOW_UPDATED_EVENT = (shared_1.WebsocketClientEvent && shared_1.WebsocketClientEvent.FLOW_UPDATED) || 'FLOW_UPDATED';

const presenceModule = async (app) => {
    await setupCommunityApi(app);
    // Hook on Fastify responses: when a flow is updated via HTTP POST /api/v1/flows/:id, broadcast FLOW_UPDATED
    app.addHook('onSend', async (request, reply, payload) => {
        if (request.method === 'POST' && typeof request.url === 'string' && request.url.includes('/flows/') && reply.statusCode < 300) {
            try {
                const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
                if (data && data.id && data.version) {
                    const projectId = request.projectId || (request.principal && request.principal.projectId);
                    if (projectId) {
                        websockets_service_1.websocketService.to(projectId).emit(FLOW_UPDATED_EVENT, {
                            flowId: data.id,
                            version: data.version,
                        });
                    }
                }
            } catch (e) {
                // Ignore parse errors on non-json responses
            }
        }
        return payload;
    });

    websockets_service_1.websocketService.addListener(shared_1.PrincipalType.USER, shared_1.WebsocketServerEvent.JOIN_PRESENCE, (socket) => {
        return async (data, principal, projectId, callback) => {
            const request = shared_1.PresenceRequest.safeParse(data);
            if (!request.success) {
                callback?.({ users: [] });
                return;
            }
            const { resourceId } = request.data;
            try {
                const resource = await collaborative_resource_1.collaborativeResource.resolve({ resourceId, projectId });
                if ((0, core_utils_1.isNil)(resource)) {
                    app.log.warn({ resourceId, user: { id: principal.id }, project: { id: projectId } }, '[JOIN_PRESENCE] Denied: resource does not belong to this project');
                    callback?.({ users: [] });
                    return;
                }
                const user = await (0, user_service_1.userService)(app.log).getMetaInformation({ id: principal.id });
                const displayName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Collaborator';
                socket.data.userDisplayName = displayName;
                socket.data.userEmail = user.email || '';
                socket.data.userImageUrl = user.imageUrl ?? null;

                await (0, presence_service_1.presenceService)(app.log).join({
                    resourceId,
                    projectId,
                    userId: principal.id,
                    userDisplayName: displayName,
                    userEmail: user.email,
                    userImageUrl: user.imageUrl ?? null,
                });
                socket.data.presenceResourceId = resourceId;
                const users = await (0, presence_service_1.presenceService)(app.log).getActiveUsers({ resourceId, projectId });
                websockets_service_1.websocketService.to(projectId).emit(shared_1.WebsocketClientEvent.PRESENCE_UPDATED, {
                    resourceId,
                    users,
                });
                registerPresenceDisconnectHandler({ socket, userId: principal.id, projectId, app });
                callback?.({ users });
            }
            catch (error) {
                app.log.error({ error }, '[JOIN_PRESENCE] Failed to join presence');
                callback?.({ users: [] });
            }
        };
    });

    websockets_service_1.websocketService.addListener(shared_1.PrincipalType.USER, shared_1.WebsocketServerEvent.LEAVE_PRESENCE, (socket) => {
        return async (data, principal, projectId) => {
            const request = shared_1.PresenceRequest.safeParse(data);
            if (!request.success) {
                return;
            }
            const { resourceId } = request.data;
            try {
                await (0, presence_service_1.presenceService)(app.log).leave({
                    resourceId,
                    projectId,
                    userId: principal.id,
                });
                socket.data.presenceResourceId = null;
                const users = await (0, presence_service_1.presenceService)(app.log).getActiveUsers({ resourceId, projectId });
                websockets_service_1.websocketService.to(projectId).emit(shared_1.WebsocketClientEvent.PRESENCE_UPDATED, {
                    resourceId,
                    users,
                });
                // Also clear cursor when leaving resource
                socket.to(projectId).emit(CURSOR_UPDATED_EVENT, {
                    resourceId,
                    userId: principal.id,
                    userDisplayName: '',
                    x: null,
                    y: null,
                    socketId: socket.id,
                    clientId: socket.data.clientId ?? socket.id,
                });
            }
            catch (error) {
                app.log.error({ error }, '[LEAVE_PRESENCE] Failed to leave presence');
            }
        };
    });

    // Realtime cursor movement listener
    websockets_service_1.websocketService.addListener(shared_1.PrincipalType.USER, MOVE_CURSOR_EVENT, (socket) => {
        return async (data, principal, projectId) => {
            if (!data || typeof data !== 'object') {
                return;
            }
            const { resourceId, x, y, selectedStep, clientId } = data;
            if (!resourceId) {
                return;
            }
            try {
                if (!socket.data.userDisplayName) {
                    try {
                        const user = await (0, user_service_1.userService)(app.log).getMetaInformation({ id: principal.id });
                        socket.data.userDisplayName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Collaborator';
                        socket.data.userEmail = user.email || '';
                        socket.data.userImageUrl = user.imageUrl ?? null;
                    } catch (e) {
                        socket.data.userDisplayName = 'Collaborator';
                    }
                }
                if (clientId) {
                    socket.data.clientId = clientId;
                }
                socket.data.presenceResourceId = resourceId;
                const displayName = socket.data.userDisplayName || 'Collaborator';

                // Broadcast cursor position and selected step to other collaborators in the project room
                socket.to(projectId).emit(CURSOR_UPDATED_EVENT, {
                    resourceId,
                    userId: principal.id,
                    userDisplayName: displayName,
                    userEmail: socket.data.userEmail,
                    userImageUrl: socket.data.userImageUrl,
                    x: typeof x === 'number' ? x : null,
                    y: typeof y === 'number' ? y : null,
                    selectedStep: selectedStep ?? null,
                    socketId: socket.id,
                    clientId: clientId ?? socket.id,
                });
            }
            catch (error) {
                app.log.error({ error }, '[MOVE_CURSOR] Failed to broadcast cursor');
            }
        };
    });

    // Realtime workflow modification broadcast listener
    websockets_service_1.websocketService.addListener(shared_1.PrincipalType.USER, FLOW_UPDATED_EVENT, (socket) => {
        return async (data, principal, projectId) => {
            if (!data || typeof data !== 'object') {
                return;
            }
            try {
                // Forward the updated flow version to all other open tabs/collaborators in this project
                socket.to(projectId).emit(FLOW_UPDATED_EVENT, data);
            }
            catch (error) {
                app.log.error({ error }, '[FLOW_UPDATED] Failed to broadcast flow update');
            }
        };
    });
};
exports.presenceModule = fp(presenceModule);

function registerPresenceDisconnectHandler({ socket, userId, projectId, app }) {
    if (socket.data.presenceDisconnectRegistered) {
        return;
    }
    socket.data.presenceDisconnectRegistered = true;
    socket.once('disconnect', async () => {
        const presenceResourceId = socket.data.presenceResourceId;
        if (typeof presenceResourceId === 'string') {
            try {
                await (0, presence_service_1.presenceService)(app.log).leave({
                    resourceId: presenceResourceId,
                    projectId,
                    userId,
                });
                const users = await (0, presence_service_1.presenceService)(app.log).getActiveUsers({ resourceId: presenceResourceId, projectId });
                websockets_service_1.websocketService.to(projectId).emit(shared_1.WebsocketClientEvent.PRESENCE_UPDATED, {
                    resourceId: presenceResourceId,
                    users,
                });
            } catch (err) {
                // Ignore disconnect errors
            }

            // Clear cursor position for disconnected user
            websockets_service_1.websocketService.to(projectId).emit(CURSOR_UPDATED_EVENT, {
                resourceId: presenceResourceId,
                userId,
                userDisplayName: '',
                x: null,
                y: null,
                socketId: socket.id,
                clientId: socket.data.clientId ?? socket.id,
            });
        }
    });
}

// ==========================================
// ANTICEIL COMMUNITY API & REALTIME ENGINE
// ==========================================
async function setupCommunityApi(app) {
    // Guard against duplicate route registrations in Fastify
    const registeredMethods = new Set();
    const origGet = app.get ? app.get.bind(app) : null;
    const origPost = app.post ? app.post.bind(app) : null;
    const origPut = app.put ? app.put.bind(app) : null;
    const origPatch = app.patch ? app.patch.bind(app) : null;
    const origDelete = app.delete ? app.delete.bind(app) : null;

    if (origGet) {
        app.get = (url, ...args) => {
            const key = `GET:${url}`;
            if (registeredMethods.has(key)) return app;
            registeredMethods.add(key);
            return origGet(url, ...args);
        };
    }
    if (origPost) {
        app.post = (url, ...args) => {
            const key = `POST:${url}`;
            if (registeredMethods.has(key)) return app;
            registeredMethods.add(key);
            return origPost(url, ...args);
        };
    }
    if (origPut) {
        app.put = (url, ...args) => {
            const key = `PUT:${url}`;
            if (registeredMethods.has(key)) return app;
            registeredMethods.add(key);
            return origPut(url, ...args);
        };
    }
    if (origPatch) {
        app.patch = (url, ...args) => {
            const key = `PATCH:${url}`;
            if (registeredMethods.has(key)) return app;
            registeredMethods.add(key);
            return origPatch(url, ...args);
        };
    }
    if (origDelete) {
        app.delete = (url, ...args) => {
            const key = `DELETE:${url}`;
            if (registeredMethods.has(key)) return app;
            registeredMethods.add(key);
            return origDelete(url, ...args);
        };
    }
    let dbReady = false;
    const memoryChannels = [];
    const memoryMessages = {};
    const members = [];
    const memoryHubs = [];
    const memoryHubMembers = {};
    const memoryRoles = {};
    const memoryInvites = {};
    const memoryBans = {};
    const memoryAuditLog = {};
    const memorySounds = {};
    const memoryEmojis = {};
    const memoryStickers = {};
    const activeCallRooms = {};
    const activeCallActivities = {};

    function getPlatformId(req) {
        if (req.principal && req.principal.platform && req.principal.platform.id) {
            return req.principal.platform.id;
        }
        try {
            const auth = req.headers && req.headers.authorization;
            if (auth && auth.startsWith('Bearer ')) {
                const parts = auth.substring(7).split('.');
                if (parts.length === 3) {
                    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                    if (payload && payload.platform && payload.platform.id) return payload.platform.id;
                    if (payload && payload.platformId) return payload.platformId;
                }
            }
        } catch (e) {}
        return null;
    }

    async function resolvePlatformId(req, ds) {
        if (req?.body?.platformId) return req.body.platformId;
        if (req?.query?.platformId) return req.query.platformId;
        if (req?.headers?.['x-platform-id']) return req.headers['x-platform-id'];
        const fromToken = getPlatformId(req);
        if (fromToken) return fromToken;
        if (ds) {
            try {
                const rows = await ds.query('SELECT id FROM "platform" LIMIT 1');
                if (rows && rows[0] && rows[0].id) return rows[0].id;
                const ch = await ds.query('SELECT platform_id FROM anticeil_community_channels WHERE platform_id IS NOT NULL LIMIT 1');
                if (ch && ch[0] && ch[0].platform_id) return ch[0].platform_id;
            } catch (e) {}
        }
        return 'anticeil-platform';
    }

    async function getDb() {
        try {
            const { databaseConnection } = require("../../../database/database-connection");
            return databaseConnection();
        } catch (e) {
            return null;
        }
    }

    async function ensureTables() {
        if (dbReady) return;
        const ds = await getDb();
        if (!ds) return;
        try {
            await ds.query(`
                CREATE TABLE IF NOT EXISTS anticeil_community_channels (
                    id VARCHAR(128) PRIMARY KEY,
                    name VARCHAR(128) NOT NULL,
                    description TEXT DEFAULT '',
                    category VARCHAR(64) DEFAULT 'CHANNELS',
                    hub_id VARCHAR(64) DEFAULT 'anticeil',
                    is_direct_message BOOLEAN DEFAULT FALSE,
                    dm_user_id VARCHAR(128),
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_messages (
                    id VARCHAR(128) PRIMARY KEY,
                    channel_id VARCHAR(128) NOT NULL,
                    sender_id VARCHAR(128) NOT NULL,
                    sender_name VARCHAR(256) NOT NULL,
                    sender_email VARCHAR(256) NOT NULL,
                    sender_avatar TEXT,
                    sender_role VARCHAR(64) DEFAULT 'member',
                    content TEXT NOT NULL,
                    attachments TEXT DEFAULT '[]',
                    reactions TEXT DEFAULT '{}',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_hubs (
                    id VARCHAR(128) PRIMARY KEY,
                    name VARCHAR(128) NOT NULL,
                    description TEXT DEFAULT '',
                    icon_type VARCHAR(64) DEFAULT 'code',
                    initials VARCHAR(16) DEFAULT 'SV',
                    icon_url TEXT,
                    server_banner_url TEXT,
                    invite_code VARCHAR(64),
                    color VARCHAR(64) DEFAULT 'bg-indigo-600',
                    tags TEXT DEFAULT '[]',
                    emojis TEXT DEFAULT '[]',
                    boosts_count INT DEFAULT 0,
                    boost_tier INT DEFAULT 0,
                    platform_id VARCHAR(128),
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_members (
                    id VARCHAR(128) PRIMARY KEY,
                    hub_id VARCHAR(128) NOT NULL,
                    user_id VARCHAR(128) NOT NULL,
                    role VARCHAR(64) DEFAULT 'member',
                    role_label VARCHAR(128) DEFAULT 'Anggota',
                    platform_id VARCHAR(128),
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_roles (
                    id VARCHAR(128) PRIMARY KEY,
                    hub_id VARCHAR(128) NOT NULL,
                    name VARCHAR(128) NOT NULL,
                    color VARCHAR(32) DEFAULT '#6366f1',
                    permissions TEXT DEFAULT '[]',
                    position INT DEFAULT 0,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_invites (
                    id VARCHAR(128) PRIMARY KEY,
                    hub_id VARCHAR(128) NOT NULL,
                    code VARCHAR(64) UNIQUE NOT NULL,
                    inviter_name VARCHAR(256) DEFAULT 'Admin',
                    max_uses INT DEFAULT 0,
                    uses INT DEFAULT 0,
                    expires_at TIMESTAMP WITH TIME ZONE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_bans (
                    id VARCHAR(128) PRIMARY KEY,
                    hub_id VARCHAR(128) NOT NULL,
                    user_id VARCHAR(128) NOT NULL,
                    user_name VARCHAR(256),
                    user_email VARCHAR(256),
                    reason TEXT DEFAULT '',
                    banned_by_name VARCHAR(256) DEFAULT 'Admin',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );

                CREATE TABLE IF NOT EXISTS anticeil_community_audit_log (
                    id VARCHAR(128) PRIMARY KEY,
                    hub_id VARCHAR(128) NOT NULL,
                    action VARCHAR(64) NOT NULL,
                    actor_name VARCHAR(256) DEFAULT 'Admin',
                    target_name VARCHAR(256) DEFAULT '',
                    details TEXT DEFAULT '{}',
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );
            `);

            // Add columns for existing databases
            try {
                await ds.query(`
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS platform_id VARCHAR(128);
                    CREATE INDEX IF NOT EXISTS idx_acc_platform ON anticeil_community_channels (platform_id);
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS type VARCHAR(32) DEFAULT 'text';
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS is_private BOOLEAN DEFAULT FALSE;
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS category_id VARCHAR(128);
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS category_name VARCHAR(128);
                    ALTER TABLE anticeil_community_channels ADD COLUMN IF NOT EXISTS permission_overwrites TEXT DEFAULT '[]';
                    UPDATE anticeil_community_channels SET type = 'voice' WHERE (LOWER(name) LIKE '%voice%' OR id LIKE '%voice%') AND (type = 'text' OR type IS NULL);
                    UPDATE anticeil_community_channels SET type = 'forum' WHERE (LOWER(name) LIKE '%forum%' OR LOWER(name) LIKE '%diskusi%' OR id LIKE '%forum%') AND (type = 'text' OR type IS NULL);
                    UPDATE anticeil_community_channels SET type = 'kanban' WHERE (LOWER(name) LIKE '%kanban%' OR id LIKE '%kanban%') AND (type = 'text' OR type IS NULL);
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS tags TEXT DEFAULT '[]';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS emojis TEXT DEFAULT '[]';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS boosts_count INT DEFAULT 0;
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS boost_tier INT DEFAULT 0;
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS icon_url TEXT;
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS platform_id VARCHAR(128);
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS onboarding TEXT DEFAULT '{}';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS safety_settings TEXT DEFAULT '{}';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS server_tag TEXT DEFAULT '{}';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS access_settings TEXT DEFAULT '{}';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS owner_id VARCHAR(128);
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS is_public BOOLEAN DEFAULT true;
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS visibility VARCHAR(32) DEFAULT 'public';

                    CREATE TABLE IF NOT EXISTS anticeil_community_applications (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        user_id VARCHAR(128) NOT NULL,
                        user_name VARCHAR(256) NOT NULL,
                        user_avatar TEXT,
                        answers TEXT DEFAULT '{}',
                        status VARCHAR(32) DEFAULT 'pending',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    CREATE INDEX IF NOT EXISTS idx_community_applications_hub ON anticeil_community_applications(hub_id);

                    CREATE TABLE IF NOT EXISTS anticeil_community_threads (
                        id VARCHAR(128) PRIMARY KEY,
                        channel_id VARCHAR(128) NOT NULL,
                        name VARCHAR(256) NOT NULL,
                        creator_id VARCHAR(128) NOT NULL,
                        creator_name VARCHAR(256) NOT NULL,
                        creator_avatar TEXT,
                        message_count INT DEFAULT 0,
                        last_message_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_community_thread_messages (
                        id VARCHAR(128) PRIMARY KEY,
                        thread_id VARCHAR(128) NOT NULL,
                        channel_id VARCHAR(128) NOT NULL,
                        sender_id VARCHAR(128) NOT NULL,
                        sender_name VARCHAR(256) NOT NULL,
                        sender_avatar TEXT,
                        sender_role VARCHAR(64) DEFAULT 'member',
                        content TEXT NOT NULL,
                        attachments TEXT DEFAULT '[]',
                        reactions TEXT DEFAULT '{}',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_friends (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        friend_id VARCHAR(128) NOT NULL,
                        friend_name VARCHAR(256) NOT NULL,
                        friend_username VARCHAR(128),
                        friend_avatar TEXT,
                        friend_email VARCHAR(256),
                        status VARCHAR(32) DEFAULT 'accepted',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        UNIQUE(user_id, friend_id)
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_friend_requests (
                        id VARCHAR(128) PRIMARY KEY,
                        sender_id VARCHAR(128) NOT NULL,
                        sender_name VARCHAR(256) NOT NULL,
                        sender_username VARCHAR(128),
                        sender_avatar TEXT,
                        receiver_id VARCHAR(128) NOT NULL,
                        receiver_name VARCHAR(256),
                        status VARCHAR(32) DEFAULT 'pending',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_server_invitations (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        inviter_id VARCHAR(128) NOT NULL,
                        invitee_id VARCHAR(128) NOT NULL,
                        status VARCHAR(32) DEFAULT 'pending',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        UNIQUE(hub_id, invitee_id)
                    );
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_comm_mem_hub_user ON anticeil_community_members(hub_id, user_id);

                    CREATE TABLE IF NOT EXISTS anticeil_message_requests (
                        id VARCHAR(128) PRIMARY KEY,
                        receiver_id VARCHAR(128) NOT NULL,
                        sender_id VARCHAR(128) NOT NULL,
                        sender_name VARCHAR(256) NOT NULL,
                        sender_username VARCHAR(128),
                        sender_avatar TEXT,
                        initial_message TEXT NOT NULL,
                        is_spam BOOLEAN DEFAULT FALSE,
                        mutual_servers INT DEFAULT 0,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_notifications (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        actor_id VARCHAR(128),
                        actor_name VARCHAR(256) NOT NULL,
                        actor_avatar TEXT,
                        type VARCHAR(64) DEFAULT 'mention',
                        title VARCHAR(256) NOT NULL,
                        summary TEXT DEFAULT '',
                        channel_id VARCHAR(128),
                        channel_name VARCHAR(128),
                        hub_id VARCHAR(128),
                        is_read BOOLEAN DEFAULT FALSE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_calendar_events (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        hub_id VARCHAR(128) NOT NULL,
                        hub_name VARCHAR(256) DEFAULT 'Anticeil',
                        channel_id VARCHAR(128),
                        channel_name VARCHAR(256),
                        title VARCHAR(256) NOT NULL,
                        description TEXT DEFAULT '',
                        type VARCHAR(64) DEFAULT 'meeting',
                        start_time TIMESTAMP WITH TIME ZONE NOT NULL,
                        end_time TIMESTAMP WITH TIME ZONE,
                        status VARCHAR(64) DEFAULT 'scheduled',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_assignments (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        title VARCHAR(256) NOT NULL,
                        description TEXT DEFAULT '',
                        column_id VARCHAR(64) DEFAULT 'todo',
                        channel_id VARCHAR(128) DEFAULT 'kanban-dev',
                        channel_name VARCHAR(128) DEFAULT 'tugas-tim',
                        hub_id VARCHAR(128) DEFAULT 'anticeil',
                        hub_name VARCHAR(128) DEFAULT 'Anticeil Official',
                        priority VARCHAR(32) DEFAULT 'medium',
                        due_date VARCHAR(64),
                        tags TEXT DEFAULT '[]',
                        completed_at TIMESTAMP WITH TIME ZONE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    ALTER TABLE anticeil_assignments ADD COLUMN IF NOT EXISTS assignee_id VARCHAR(128);
                    ALTER TABLE anticeil_assignments ADD COLUMN IF NOT EXISTS assignee_name VARCHAR(256);
                    ALTER TABLE anticeil_assignments ADD COLUMN IF NOT EXISTS assignee_avatar TEXT;

                    CREATE TABLE IF NOT EXISTS anticeil_call_logs (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        peer_id VARCHAR(128) NOT NULL,
                        peer_name VARCHAR(256) NOT NULL,
                        peer_avatar TEXT,
                        type VARCHAR(32) DEFAULT 'incoming',
                        is_video BOOLEAN DEFAULT FALSE,
                        duration VARCHAR(64),
                        timestamp TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    ALTER TABLE anticeil_call_logs ADD COLUMN IF NOT EXISTS colony_id VARCHAR(128);
                    ALTER TABLE anticeil_call_logs ADD COLUMN IF NOT EXISTS hub_name VARCHAR(256);
                    ALTER TABLE anticeil_call_logs ADD COLUMN IF NOT EXISTS hub_icon TEXT;
                    ALTER TABLE anticeil_call_logs ADD COLUMN IF NOT EXISTS is_dm BOOLEAN DEFAULT TRUE;

                    CREATE TABLE IF NOT EXISTS anticeil_community_channel_reads (
                        user_id VARCHAR(128) NOT NULL,
                        channel_id VARCHAR(128) NOT NULL,
                        last_read_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        PRIMARY KEY (user_id, channel_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_acc_reads ON anticeil_community_channel_reads (user_id, channel_id);

                    ALTER TABLE anticeil_community_messages ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN DEFAULT FALSE;
                    ALTER TABLE anticeil_community_messages ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMP WITH TIME ZONE;
                    ALTER TABLE anticeil_community_messages ADD COLUMN IF NOT EXISTS pinned_by VARCHAR(256);
                    ALTER TABLE anticeil_community_messages ADD COLUMN IF NOT EXISTS reply_to TEXT;

                    CREATE TABLE IF NOT EXISTS anticeil_channel_notifications (
                        user_id VARCHAR(128) NOT NULL,
                        channel_id VARCHAR(128) NOT NULL,
                        level VARCHAR(32) DEFAULT 'all',
                        is_muted BOOLEAN DEFAULT FALSE,
                        mute_duration VARCHAR(64),
                        muted_until TIMESTAMP WITH TIME ZONE,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        PRIMARY KEY (user_id, channel_id)
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_community_server_emojis (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        code VARCHAR(128) NOT NULL,
                        url TEXT NOT NULL,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_community_server_stickers (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        url TEXT NOT NULL,
                        tags TEXT DEFAULT '[]',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_community_server_sounds (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        emoji VARCHAR(32) DEFAULT '🔊',
                        volume NUMERIC DEFAULT 1.0,
                        sound_url TEXT,
                        sound_type VARCHAR(64) DEFAULT 'synthesized',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_user_profiles (
                        user_id VARCHAR(128) PRIMARY KEY,
                        bio TEXT DEFAULT 'Your life in one sentence',
                        pronouns VARCHAR(64) DEFAULT '',
                        banner_color VARCHAR(32) DEFAULT '#5c4d44',
                        banner_url TEXT,
                        avatar_url TEXT,
                        status_thought TEXT DEFAULT 'Shower thought?',
                        widgets JSONB DEFAULT '{}'::jsonb,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    ALTER TABLE anticeil_user_profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT;
                    ALTER TABLE anticeil_user_profiles ADD COLUMN IF NOT EXISTS banner_url TEXT;

                    CREATE TABLE IF NOT EXISTS anticeil_blocked_users (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        blocked_user_id VARCHAR(128) NOT NULL,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        UNIQUE(user_id, blocked_user_id)
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_user_subscriptions (
                        user_id VARCHAR(128) PRIMARY KEY,
                        plan_id VARCHAR(64) NOT NULL DEFAULT 'free',
                        plan_name VARCHAR(128) NOT NULL DEFAULT 'Anticeil Free Tier',
                        status VARCHAR(32) NOT NULL DEFAULT 'none',
                        boost_slots INT DEFAULT 0,
                        renews_at TIMESTAMP WITH TIME ZONE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_billing_transactions (
                        id VARCHAR(128) PRIMARY KEY,
                        user_id VARCHAR(128) NOT NULL,
                        plan_id VARCHAR(64) NOT NULL,
                        description VARCHAR(255) NOT NULL,
                        amount INT NOT NULL,
                        currency VARCHAR(10) DEFAULT 'IDR',
                        status VARCHAR(32) NOT NULL DEFAULT 'pending',
                        payment_type VARCHAR(64),
                        snap_token TEXT,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_community_boosters (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        user_id VARCHAR(128) NOT NULL,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_gifts (
                        id VARCHAR(128) PRIMARY KEY,
                        sender_user_id VARCHAR(128) NOT NULL,
                        code VARCHAR(64) UNIQUE NOT NULL,
                        type VARCHAR(64) NOT NULL,
                        title VARCHAR(128) NOT NULL,
                        recipient_email VARCHAR(128),
                        recipient_user_id VARCHAR(128),
                        redeemed BOOLEAN DEFAULT FALSE,
                        redeemed_at TIMESTAMP WITH TIME ZONE,
                        order_id VARCHAR(128),
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_user_settings (
                        user_id VARCHAR(128) PRIMARY KEY,
                        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_colony_webhooks (
                        id VARCHAR(128) PRIMARY KEY,
                        colony_id VARCHAR(128) NOT NULL,
                        channel_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL DEFAULT 'Captain Hook',
                        avatar_url TEXT,
                        token VARCHAR(128) UNIQUE NOT NULL,
                        created_by VARCHAR(128),
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    CREATE INDEX IF NOT EXISTS idx_colony_webhooks ON anticeil_colony_webhooks(colony_id);

                    CREATE TABLE IF NOT EXISTS anticeil_dm_clears (
                        channel_id VARCHAR(255) NOT NULL,
                        user_id VARCHAR(128) NOT NULL,
                        cleared_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
                        PRIMARY KEY (channel_id, user_id)
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_message_hides (
                        message_id VARCHAR(128) NOT NULL,
                        user_id VARCHAR(128) NOT NULL,
                        hidden_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
                        PRIMARY KEY (message_id, user_id)
                    );

                    CREATE TABLE IF NOT EXISTS anticeil_colony_templates (
                        code VARCHAR(64) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        description TEXT DEFAULT '',
                        creator_name VARCHAR(128) DEFAULT 'Admin',
                        usage_count INT DEFAULT 0,
                        blueprint TEXT DEFAULT '{}',
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    CREATE INDEX IF NOT EXISTS idx_colony_templates_hub ON anticeil_colony_templates(hub_id);
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS template_settings TEXT DEFAULT '{}';
                    ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS installed_apps TEXT DEFAULT '[]';

                    CREATE TABLE IF NOT EXISTS anticeil_colony_apps (
                        id VARCHAR(128) PRIMARY KEY,
                        hub_id VARCHAR(128) NOT NULL,
                        app_id VARCHAR(128) NOT NULL,
                        name VARCHAR(128) NOT NULL,
                        description TEXT DEFAULT '',
                        category VARCHAR(64) DEFAULT 'Utilities',
                        icon TEXT,
                        banner TEXT,
                        badge VARCHAR(128),
                        verified BOOLEAN DEFAULT FALSE,
                        slash_commands TEXT DEFAULT '[]',
                        permissions TEXT DEFAULT '[]',
                        allowed_channels TEXT DEFAULT '[]',
                        settings TEXT DEFAULT '{}',
                        enabled BOOLEAN DEFAULT TRUE,
                        installed_by VARCHAR(128) DEFAULT 'Admin',
                        installed_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                        UNIQUE(hub_id, app_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_colony_apps_hub ON anticeil_colony_apps(hub_id);

                    -- 100% Unified Colony Database Views (Zero-Downtime Migration)
                    CREATE OR REPLACE VIEW anticeil_colonies AS SELECT * FROM anticeil_community_hubs;
                    CREATE OR REPLACE VIEW anticeil_colony_channels AS SELECT * FROM anticeil_community_channels;
                    CREATE OR REPLACE VIEW anticeil_colony_messages AS SELECT * FROM anticeil_community_messages;
                    CREATE OR REPLACE VIEW anticeil_colony_members AS SELECT * FROM anticeil_community_members;
                    CREATE OR REPLACE VIEW anticeil_colony_roles AS SELECT * FROM anticeil_community_roles;
                    CREATE OR REPLACE VIEW anticeil_colony_invites AS SELECT * FROM anticeil_community_invites;
                    CREATE OR REPLACE VIEW anticeil_colony_bans AS SELECT * FROM anticeil_community_bans;
                    CREATE OR REPLACE VIEW anticeil_colony_audit_log AS SELECT * FROM anticeil_community_audit_log;
                    CREATE OR REPLACE VIEW anticeil_colony_emojis AS SELECT * FROM anticeil_community_server_emojis;
                    CREATE OR REPLACE VIEW anticeil_colony_stickers AS SELECT * FROM anticeil_community_server_stickers;
                    CREATE OR REPLACE VIEW anticeil_colony_sounds AS SELECT * FROM anticeil_community_server_sounds;

                    CREATE TABLE IF NOT EXISTS anticeil_key_value (
                        key VARCHAR(256) PRIMARY KEY,
                        value JSONB NOT NULL,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                    );
                    -- Persistent fullstack shop and quest storage preserved
                `);
            } catch (alterErr) {}


            // Seed default hub if none exists
            try {
                const count = await ds.query('SELECT count(*) as c FROM anticeil_community_hubs');
                if (count && count[0] && Number(count[0].c) === 0) {
                    await ds.query(`
                        INSERT INTO anticeil_community_hubs (id, name, description, icon_type, initials, invite_code, color, tags, emojis, boosts_count, boost_tier)
                        VALUES ('anticeil', 'Pesan Langsung', 'Saluran pesan langsung untuk obrolan pribadi dengan rekan tim.', 'logo', 'DM', 'ANTICEIL', 'bg-indigo-600', '["komunitas","anticeil"]', '[{"id":"1","name":"rocket","char":"🚀"},{"id":"2","name":"fire","char":"🔥"}]', 0, 0)
                        ON CONFLICT (id) DO NOTHING
                    `);
                }
            } catch (seedErr) {}

            // Ensure every server (hub) has default Voice and Forum channels if missing
            try {
                const hubs = await ds.query('SELECT id, name, platform_id FROM anticeil_community_hubs WHERE id != $1', ['anticeil']);
                for (const h of hubs || []) {
                    const chs = await ds.query('SELECT type FROM anticeil_community_channels WHERE hub_id = $1', [h.id]);
                    const types = (chs || []).map(c => c.type || 'text');
                    const platId = h.platform_id || (await resolvePlatformId({}, ds));
                    if (!types.includes('voice')) {
                        const voiceId = `ch-${Date.now().toString(36)}-voice-${Math.random().toString(36).slice(2, 6)}`;
                        await ds.query(
                            'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                            [voiceId, 'General Voice', 'Saluran suara dan video', 'CHANNELS', h.id, false, platId, 'voice', false]
                        );
                    }
                    if (!types.includes('forum')) {
                        const forumId = `ch-${Date.now().toString(36)}-forum-${Math.random().toString(36).slice(2, 6)}`;
                        await ds.query(
                            'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                            [forumId, 'forum-diskusi', 'Ruang diskusi terorganisir', 'CHANNELS', h.id, false, platId, 'forum', false]
                        );
                    }
                }
            } catch (seedChErr) {}

            // Migrate legacy un-isolated data (no platform_id) to current platform so nothing gets deleted
            try {
                const defaultPlat = await resolvePlatformId({}, ds);
                await ds.query(`UPDATE anticeil_community_channels SET platform_id = $1 WHERE platform_id IS NULL`, [defaultPlat]);
                await ds.query(`UPDATE anticeil_community_hubs SET platform_id = $1 WHERE platform_id IS NULL`, [defaultPlat]);
            } catch (cleanErr) {}

            dbReady = true;
        } catch (err) {
            app.log.warn({ err }, '[Community API] Database initialization warning, using in-memory');
        }
    }

    ensureTables().catch(() => {});

    // --- CHANNELS HANDLERS ---
    const getChannelsHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const hubId = req.query?.hubId;
        const platformId = await resolvePlatformId(req, ds);
        if (ds && dbReady) {
            try {
                let rows;
                if (hubId) {
                    rows = await ds.query('SELECT * FROM anticeil_community_channels WHERE hub_id = $1 ORDER BY created_at ASC', [hubId]);
                } else {
                    rows = await ds.query('SELECT * FROM anticeil_community_channels ORDER BY created_at ASC');
                }
                
                rows = rows || [];
                // Deduplicate existing channels by (hub_id, type, name) keeping the earliest created one
                const seenTypes = new Map();
                for (const r of rows) {
                    const hId = r.hub_id || 'anticeil';
                    const resolvedType = (r.type && r.type !== 'text') ? r.type : (
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('voice') ? 'voice' :
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('forum') || ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('diskusi') ? 'forum' :
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('kanban') ? 'kanban' : (r.type || 'text')
                    );
                    const key = `${hId}:${resolvedType}:${(r.name || '').trim().toLowerCase()}`;
                    if (!seenTypes.has(key)) {
                        seenTypes.set(key, { ...r, type: resolvedType });
                    }
                }
                rows = Array.from(seenTypes.values());

                // If a specific server has no channels yet, auto-create 1 text (general) + 1 voice (General)
                if (hubId && hubId !== 'anticeil') {
                    const serverRows = rows.filter(r => (r.hub_id || 'anticeil') === hubId);
                    if (serverRows.length === 0) {
                        const defaultChId = `ch-${hubId}-general`;
                        const defaultText = {
                            id: defaultChId,
                            name: 'general',
                            description: 'Saluran obrolan umum',
                            category: 'CHANNELS',
                            hub_id: hubId,
                            is_direct_message: false,
                            platform_id: platformId,
                            type: 'text',
                            is_private: false
                        };
                        try {
                            await ds.query(
                                'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                                [defaultText.id, defaultText.name, defaultText.description, defaultText.category, defaultText.hub_id, false, platformId, 'text', false]
                            );
                            rows.unshift(defaultText);
                        } catch (e) {}

                        const voiceChId = `ch-${hubId}-voice`;
                        const defaultVoice = {
                            id: voiceChId,
                            name: 'General',
                            description: 'Saluran suara dan video',
                            category: 'CHANNELS',
                            hub_id: hubId,
                            is_direct_message: false,
                            platform_id: platformId,
                            type: 'voice',
                            is_private: false
                        };
                        try {
                            await ds.query(
                                'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                                [defaultVoice.id, defaultVoice.name, defaultVoice.description, defaultVoice.category, defaultVoice.hub_id, false, platformId, 'voice', false]
                            );
                            rows.push(defaultVoice);
                        } catch (e) {}
                    }
                }

                return (rows || []).map(r => {
                    const resolvedType = (r.type && r.type !== 'text') ? r.type : (
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('voice') ? 'voice' :
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('forum') || ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('diskusi') ? 'forum' :
                        ((r.name || '') + ' ' + (r.id || '')).toLowerCase().includes('kanban') ? 'kanban' : (r.type || 'text')
                    );
                    let overwrites = [];
                    if (r.permission_overwrites) {
                        try {
                            overwrites = typeof r.permission_overwrites === 'string' ? JSON.parse(r.permission_overwrites) : r.permission_overwrites;
                        } catch {}
                    }
                    return {
                        id: r.id,
                        name: r.name,
                        description: r.description || '',
                        category: r.category || 'CHANNELS',
                        hubId: r.hub_id || 'anticeil',
                        colonyId: r.hub_id || 'anticeil',
                        categoryId: r.category_id || undefined,
                        categoryName: r.category_name || undefined,
                        type: resolvedType,
                        isPrivate: Boolean(r.is_private),
                        isDirectMessage: Boolean(r.is_direct_message),
                        dmUserId: r.dm_user_id || undefined,
                        permissionOverwrites: Array.isArray(overwrites) ? overwrites : []
                    };
                });
            } catch (e) {}
        }
        let filtered = memoryChannels.filter(c => !hubId || c.hubId === hubId || c.colonyId === hubId);
        if (hubId && hubId !== 'anticeil') {
            const types = filtered.map(c => c.type || 'text');
            if (filtered.length === 0) {
                const gen = {
                    id: `ch-${Date.now().toString(36)}-general`,
                    name: 'general',
                    description: 'Saluran obrolan umum',
                    category: 'CHANNELS',
                    hubId: hubId,
                    colonyId: hubId,
                    type: 'text',
                    isPrivate: false,
                    isDirectMessage: false
                };
                memoryChannels.push(gen);
                filtered.push(gen);
            }
            if (!types.includes('voice')) {
                const genV = {
                    id: `ch-${Date.now().toString(36)}-voice-${Math.random().toString(36).slice(2, 6)}`,
                    name: 'General Voice',
                    description: 'Saluran suara dan video',
                    category: 'CHANNELS',
                    hubId: hubId,
                    colonyId: hubId,
                    type: 'voice',
                    isPrivate: false,
                    isDirectMessage: false
                };
                memoryChannels.push(genV);
                filtered.push(genV);
            }
            if (!types.includes('forum')) {
                const genF = {
                    id: `ch-${Date.now().toString(36)}-forum-${Math.random().toString(36).slice(2, 6)}`,
                    name: 'forum-diskusi',
                    description: 'Ruang diskusi terorganisir',
                    category: 'CHANNELS',
                    hubId: hubId,
                    colonyId: hubId,
                    type: 'forum',
                    isPrivate: false,
                    isDirectMessage: false
                };
                memoryChannels.push(genF);
                filtered.push(genF);
            }
        }
        return filtered;
    };

    const MAX_COLONY_CHANNELS = 500;
    const MAX_COLONY_ROLES = 250;
    const MAX_VOICE_USERS_MESH = 25;
    const MAX_STAGE_LISTENERS_MESH = 100;

    function clampChannelUserLimit(type, userLimit) {
        if (typeof userLimit !== 'number' || !Number.isFinite(userLimit)) return undefined;
        const normalized = Math.max(0, Math.floor(userLimit));
        if (normalized === 0) return 0;
        if (type === 'voice') return Math.min(normalized, MAX_VOICE_USERS_MESH);
        if (type === 'stage') return Math.min(normalized, MAX_STAGE_LISTENERS_MESH);
        return normalized;
    }

    const createChannelHandler = async (req, reply) => {
        await ensureTables();
        const body = req.body || {};
        const { name, description = '', category = 'CHANNELS', type = 'text', isPrivate = false } = body;
        const targetHubId = body.hubId || body.colonyId || 'anticeil';
        const targetCategoryId = body.categoryId || null;
        const targetCategoryName = body.categoryName || null;
        if (!name) {
            return reply.status(400).send({ message: 'Channel name is required' });
        }
        const ds = await getDb();
        let existingCount = memoryChannels.filter(c => (c.hubId === targetHubId || c.colonyId === targetHubId) && !c.isDirectMessage && !c.isGroupDm).length;
        if (ds && dbReady) {
            try {
                const cntRows = await ds.query(
                    'SELECT COUNT(*)::int AS cnt FROM anticeil_community_channels WHERE hub_id = $1 AND (is_direct_message = false OR is_direct_message IS NULL)',
                    [targetHubId]
                );
                if (cntRows && cntRows[0]) existingCount = Math.max(existingCount, Number(cntRows[0].cnt || 0));
            } catch (e) {}
        }
        if (existingCount >= MAX_COLONY_CHANNELS) {
            return reply.status(400).send({
                error: 'COLONY_CHANNEL_LIMIT_REACHED',
                message: `Maksimal ${MAX_COLONY_CHANNELS} channel per Colony telah tercapai.`,
            });
        }
        const clampedUserLimit = clampChannelUserLimit(type, body.userLimit);
        const platformId = await resolvePlatformId(req, ds);
        const cleanName = type === 'voice' 
            ? name.trim() 
            : (name.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || `channel-${Date.now()}`);
        const id = `ch-${Date.now().toString(36)}-${type}-${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 20) || 'ch'}`;
        const newChannel = {
            id,
            name: cleanName,
            description,
            category,
            hubId: targetHubId,
            colonyId: targetHubId,
            categoryId: targetCategoryId,
            categoryName: targetCategoryName,
            type,
            isPrivate: Boolean(isPrivate),
            isDirectMessage: false,
            ...(clampedUserLimit !== undefined ? { userLimit: clampedUserLimit } : {}),
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private, category_id, category_name) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO UPDATE SET name=$2, description=$3, type=$8, is_private=$9, category_id=$10, category_name=$11',
                    [id, cleanName, description, category, targetHubId, false, platformId, type, Boolean(isPrivate), targetCategoryId, targetCategoryName]
                );
            } catch (e) {}
        }
        memoryChannels.push(newChannel);
        if (app.io) {
            app.io.emit('COMMUNITY_CHANNEL_CREATED', newChannel);
        }
        return newChannel;
    };

    const updateChannelHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const { name, description, type, isPrivate, permissionOverwrites } = req.body || {};
        const jsonOverwrites = permissionOverwrites !== undefined ? JSON.stringify(permissionOverwrites) : null;
        const ds = await getDb();
        let updatedChannel = null;
        if (ds && dbReady) {
            try {
                const platformId = await resolvePlatformId(req, ds);
                const res = await ds.query(
                    'UPDATE anticeil_community_channels SET name = COALESCE($1, name), description = COALESCE($2, description), type = COALESCE($3, type), is_private = COALESCE($4, is_private), permission_overwrites = COALESCE($5, permission_overwrites), updated_at = NOW() WHERE id = $6 AND (platform_id = $7 OR platform_id IS NULL) RETURNING *',
                    [name, description, type, typeof isPrivate === 'boolean' ? isPrivate : null, jsonOverwrites, id, platformId]
                );
                if (res && res[0]) {
                    let overwrites = [];
                    if (res[0].permission_overwrites) {
                        try {
                            overwrites = typeof res[0].permission_overwrites === 'string' ? JSON.parse(res[0].permission_overwrites) : res[0].permission_overwrites;
                        } catch {}
                    }
                    updatedChannel = {
                        id: res[0].id,
                        name: res[0].name,
                        description: res[0].description,
                        category: res[0].category,
                        hubId: res[0].hub_id,
                        type: res[0].type || 'text',
                        isPrivate: Boolean(res[0].is_private),
                        isDirectMessage: Boolean(res[0].is_direct_message),
                        permissionOverwrites: Array.isArray(overwrites) ? overwrites : []
                    };
                }
            } catch (e) {}
        }
        const memIdx = memoryChannels.findIndex(c => c.id === id);
        if (memIdx >= 0) {
            if (name) memoryChannels[memIdx].name = name;
            if (description !== undefined) memoryChannels[memIdx].description = description;
            if (type) memoryChannels[memIdx].type = type;
            if (isPrivate !== undefined) memoryChannels[memIdx].isPrivate = isPrivate;
            if (permissionOverwrites !== undefined) memoryChannels[memIdx].permissionOverwrites = permissionOverwrites;
            if (!updatedChannel) {
                updatedChannel = {
                    id,
                    name: memoryChannels[memIdx].name,
                    description: memoryChannels[memIdx].description,
                    category: memoryChannels[memIdx].category,
                    hubId: memoryChannels[memIdx].hub_id,
                    type: memoryChannels[memIdx].type || 'text',
                    isPrivate: Boolean(memoryChannels[memIdx].isPrivate),
                    isDirectMessage: Boolean(memoryChannels[memIdx].isDirectMessage),
                    permissionOverwrites: memoryChannels[memIdx].permissionOverwrites || []
                };
            }
        }
        if (!updatedChannel) {
            updatedChannel = { id, name: name || 'channel', description: description || '', category: 'CHANNELS', hubId: 'anticeil', type: type || 'text', isPrivate: Boolean(isPrivate), isDirectMessage: false, permissionOverwrites: permissionOverwrites || [] };
        }
        if (app.io && updatedChannel) {
            app.io.emit('COMMUNITY_CHANNEL_UPDATED', updatedChannel);
        }
        return updatedChannel;
    };

    const getChannelPermissionsHandler = async (req, reply) => {
        await ensureTables();
        const { channelId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT permission_overwrites FROM anticeil_community_channels WHERE id = $1', [channelId]);
                if (rows && rows[0] && rows[0].permission_overwrites) {
                    const parsed = typeof rows[0].permission_overwrites === 'string'
                        ? JSON.parse(rows[0].permission_overwrites)
                        : rows[0].permission_overwrites;
                    return Array.isArray(parsed) ? parsed : [];
                }
            } catch (e) {}
        }
        const mem = memoryChannels.find(c => c.id === channelId);
        return mem?.permissionOverwrites || [];
    };

    const updateChannelPermissionHandler = async (req, reply) => {
        await ensureTables();
        const { channelId, targetId } = req.params;
        const { type = 'role', name = targetId, allow = [], deny = [] } = req.body || {};
        const ds = await getDb();
        const overwriteItem = {
            id: targetId,
            type,
            name,
            allow: Array.isArray(allow) ? allow : [],
            deny: Array.isArray(deny) ? deny : []
        };
        let hubId = 'anticeil';
        let chName = channelId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT hub_id, name, permission_overwrites FROM anticeil_community_channels WHERE id = $1', [channelId]);
                if (rows && rows[0]) {
                    hubId = rows[0].hub_id || 'anticeil';
                    chName = rows[0].name || channelId;
                    let currentOverwrites = [];
                    if (rows[0].permission_overwrites) {
                        try {
                            currentOverwrites = typeof rows[0].permission_overwrites === 'string'
                                ? JSON.parse(rows[0].permission_overwrites)
                                : rows[0].permission_overwrites;
                        } catch {}
                    }
                    if (!Array.isArray(currentOverwrites)) currentOverwrites = [];
                    const nextOverwrites = [
                        ...currentOverwrites.filter(o => o.id !== targetId),
                        overwriteItem
                    ];
                    await ds.query(
                        'UPDATE anticeil_community_channels SET permission_overwrites = $1, updated_at = NOW() WHERE id = $2',
                        [JSON.stringify(nextOverwrites), channelId]
                    );
                }
            } catch (e) {}
        }

        const mem = memoryChannels.find(c => c.id === channelId);
        if (mem) {
            if (!Array.isArray(mem.permissionOverwrites)) mem.permissionOverwrites = [];
            mem.permissionOverwrites = [
                ...mem.permissionOverwrites.filter(o => o.id !== targetId),
                overwriteItem
            ];
            hubId = mem.hubId || hubId;
            chName = mem.name || chName;
        }

        await recordAuditLog(ds, hubId, 'CHANNEL_PERMISSION_UPDATE', req.principal?.name || 'Admin', `#${chName}`, {
            targetId,
            type,
            allowCount: allow.length,
            denyCount: deny.length
        });

        if (app.io) {
            app.io.emit('COMMUNITY_CHANNEL_PERMISSIONS_UPDATED', {
                channelId,
                overwrite: overwriteItem
            });
        }

        return overwriteItem;
    };

    const deleteChannelPermissionHandler = async (req, reply) => {
        await ensureTables();
        const { channelId, targetId } = req.params;
        const ds = await getDb();
        let hubId = 'anticeil';
        let chName = channelId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT hub_id, name, permission_overwrites FROM anticeil_community_channels WHERE id = $1', [channelId]);
                if (rows && rows[0]) {
                    hubId = rows[0].hub_id || 'anticeil';
                    chName = rows[0].name || channelId;
                    let currentOverwrites = [];
                    if (rows[0].permission_overwrites) {
                        try {
                            currentOverwrites = typeof rows[0].permission_overwrites === 'string'
                                ? JSON.parse(rows[0].permission_overwrites)
                                : rows[0].permission_overwrites;
                        } catch {}
                    }
                    if (Array.isArray(currentOverwrites)) {
                        const nextOverwrites = currentOverwrites.filter(o => o.id !== targetId);
                        await ds.query(
                            'UPDATE anticeil_community_channels SET permission_overwrites = $1, updated_at = NOW() WHERE id = $2',
                            [JSON.stringify(nextOverwrites), channelId]
                        );
                    }
                }
            } catch (e) {}
        }

        const mem = memoryChannels.find(c => c.id === channelId);
        if (mem && Array.isArray(mem.permissionOverwrites)) {
            mem.permissionOverwrites = mem.permissionOverwrites.filter(o => o.id !== targetId);
            hubId = mem.hubId || hubId;
            chName = mem.name || chName;
        }

        await recordAuditLog(ds, hubId, 'CHANNEL_PERMISSION_DELETE', req.principal?.name || 'Admin', `#${chName}`, {
            targetId
        });

        if (app.io) {
            app.io.emit('COMMUNITY_CHANNEL_PERMISSIONS_UPDATED', {
                channelId,
                deletedTargetId: targetId
            });
        }

        return { success: true, channelId, targetId };
    };

    // --- FORUM THREADS HANDLERS ---
    const getThreadsHandler = async (req, reply) => {
        await ensureTables();
        const { channelId } = req.params;
        const search = req.query?.search;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                let query = 'SELECT * FROM anticeil_community_threads WHERE channel_id = $1';
                const params = [channelId];
                if (search) {
                    query += ' AND LOWER(name) LIKE $2';
                    params.push(`%${search.toLowerCase()}%`);
                }
                query += ' ORDER BY last_message_at DESC';
                const rows = await ds.query(query, params);
                return (rows || []).map(r => ({
                    id: r.id,
                    channelId: r.channel_id,
                    name: r.name,
                    creatorId: r.creator_id,
                    creatorName: r.creator_name,
                    creatorAvatar: r.creator_avatar,
                    messageCount: Number(r.message_count) || 0,
                    lastMessageAt: r.last_message_at,
                    createdAt: r.created_at
                }));
            } catch (e) {}
        }
        return [];
    };

    const createThreadHandler = async (req, reply) => {
        await ensureTables();
        const { channelId } = req.params;
        const { name, creatorName = 'User', creatorAvatar = null, initialMessage = '' } = req.body || {};
        if (!name) return reply.status(400).send({ message: 'Thread name is required' });
        const id = `thread_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const ds = await getDb();
        const user = req.principal || {};
        const creatorId = user.id || 'user';
        const now = new Date().toISOString();
        const thread = {
            id,
            channelId,
            name: name.trim(),
            creatorId,
            creatorName,
            creatorAvatar,
            messageCount: initialMessage ? 1 : 0,
            lastMessageAt: now,
            createdAt: now
        };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_threads (id, channel_id, name, creator_id, creator_name, creator_avatar, message_count, last_message_at, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
                    [id, channelId, thread.name, creatorId, creatorName, creatorAvatar, thread.messageCount, now, now, now]
                );
                if (initialMessage) {
                    const msgId = `msg_th_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                    await ds.query(
                        'INSERT INTO anticeil_community_thread_messages (id, thread_id, channel_id, sender_id, sender_name, sender_avatar, content, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                        [msgId, id, channelId, creatorId, creatorName, creatorAvatar, initialMessage, now]
                    );
                }
            } catch (e) {}
        }
        if (app.io) {
            app.io.emit('COMMUNITY_THREAD_CREATED', thread);
        }
        return thread;
    };

    const getThreadMessagesHandler = async (req, reply) => {
        await ensureTables();
        const { threadId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_thread_messages WHERE thread_id = $1 ORDER BY created_at ASC', [threadId]);
                return (rows || []).map(r => ({
                    id: r.id,
                    threadId: r.thread_id,
                    channelId: r.channel_id,
                    senderId: r.sender_id,
                    senderName: r.sender_name,
                    senderAvatar: r.sender_avatar,
                    senderRole: r.sender_role || 'member',
                    content: r.content,
                    attachments: typeof r.attachments === 'string' ? JSON.parse(r.attachments || '[]') : (r.attachments || []),
                    reactions: typeof r.reactions === 'string' ? JSON.parse(r.reactions || '{}') : (r.reactions || {}),
                    createdAt: r.created_at
                }));
            } catch (e) {}
        }
        return [];
    };

    const sendThreadMessageHandler = async (req, reply) => {
        await ensureTables();
        const { threadId } = req.params;
        const { channelId, content, senderName = 'User', senderAvatar = null, senderRole = 'member', attachments = [] } = req.body || {};
        const id = `msg_th_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const user = req.principal || {};
        const senderId = user.id || 'user';
        const now = new Date().toISOString();
        const msg = {
            id,
            threadId,
            channelId,
            senderId,
            senderName,
            senderAvatar,
            senderRole,
            content: content || '',
            attachments,
            reactions: {},
            replyTo: body.replyTo || null,
            createdAt: now
        };
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_thread_messages (id, thread_id, channel_id, sender_id, sender_name, sender_avatar, sender_role, content, attachments, reactions, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
                    [id, threadId, channelId || '', senderId, senderName, senderAvatar, senderRole, msg.content, JSON.stringify(attachments), JSON.stringify({}), now]
                );
                await ds.query(
                    'UPDATE anticeil_community_threads SET message_count = message_count + 1, last_message_at = $1, updated_at = $1 WHERE id = $2',
                    [now, threadId]
                );
            } catch (e) {}
        }
        if (app.io) {
            app.io.emit('COMMUNITY_THREAD_MESSAGE_CREATED', msg);
        }
        return msg;
    };

    const deleteChannelHandler = async (req) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const platformId = await resolvePlatformId(req, ds);
                await ds.query('DELETE FROM anticeil_community_messages WHERE channel_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_assignments WHERE channel_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_calendar_events WHERE channel_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_channels WHERE id = $1 AND (platform_id = $2 OR platform_id IS NULL)', [id, platformId]);
            } catch (e) {}
        }
        const memIdx = memoryChannels.findIndex(c => c.id === id);
        if (memIdx >= 0) memoryChannels.splice(memIdx, 1);
        delete memoryMessages[id];

        if (app.io) {
            app.io.emit('COMMUNITY_CHANNEL_DELETED', { id });
        }
        return { success: true, id };
    };

    // --- MESSAGES HANDLERS ---
    const getMessagesHandler = async (req) => {
        await ensureTables();
        const { channelId } = req.params;
        const reqUserId = getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                let clearedAfter = null;
                if (String(channelId).startsWith('dm-') && reqUserId && reqUserId !== 'default-user') {
                    const clr = await ds.query(
                        'SELECT MAX(cleared_at) AS cleared_at FROM anticeil_dm_clears WHERE channel_id = $1 AND user_id = $2',
                        [channelId, reqUserId]
                    );
                    if (clr && clr[0] && clr[0].cleared_at) {
                        clearedAfter = clr[0].cleared_at;
                    }
                }
                const hasUser = Boolean(reqUserId && reqUserId !== 'default-user');
                let rows;
                if (hasUser && clearedAfter) {
                    rows = await ds.query(
                        `SELECT m.* FROM anticeil_community_messages m
                         WHERE m.channel_id = $1 AND m.created_at > $2
                           AND NOT EXISTS (SELECT 1 FROM anticeil_message_hides mh WHERE mh.message_id = m.id AND mh.user_id = $3)
                         ORDER BY m.created_at ASC LIMIT 200`,
                        [channelId, clearedAfter, reqUserId]
                    );
                } else if (hasUser) {
                    rows = await ds.query(
                        `SELECT m.* FROM anticeil_community_messages m
                         WHERE m.channel_id = $1
                           AND NOT EXISTS (SELECT 1 FROM anticeil_message_hides mh WHERE mh.message_id = m.id AND mh.user_id = $2)
                         ORDER BY m.created_at ASC LIMIT 200`,
                        [channelId, reqUserId]
                    );
                } else {
                    rows = await ds.query(
                        'SELECT * FROM anticeil_community_messages WHERE channel_id = $1 ORDER BY created_at ASC LIMIT 200',
                        [channelId]
                    );
                }
                return (rows || []).map(r => ({
                    id: r.id,
                    channelId: r.channel_id,
                    senderId: r.sender_id,
                    senderName: r.sender_name,
                    senderEmail: r.sender_email,
                    senderAvatar: r.sender_avatar || null,
                    senderRole: r.sender_role || 'member',
                    content: r.content,
                    createdAt: (r.created_at instanceof Date) ? r.created_at.toISOString() : String(r.created_at),
                    attachments: typeof r.attachments === 'string' ? JSON.parse(r.attachments || '[]') : (r.attachments || []),
                    reactions: typeof r.reactions === 'string' ? JSON.parse(r.reactions || '{}') : (r.reactions || {}),
                    isPinned: Boolean(r.is_pinned),
                    pinnedAt: r.pinned_at ? ((r.pinned_at instanceof Date) ? r.pinned_at.toISOString() : String(r.pinned_at)) : null,
                    pinnedBy: r.pinned_by || null,
                    replyTo: typeof r.reply_to === 'string' ? JSON.parse(r.reply_to || 'null') : (r.reply_to || null)
                }));
            } catch (e) {}
        }
        return memoryMessages[channelId] || [];
    };

    const messageRateLimitMap = {};
    const messageLastContentMap = {};

    const createMessageHandler = async (req, reply) => {
        await ensureTables();
        const { channelId } = req.params;
        const body = req.body || {};
        if (!body.content && (!body.attachments || body.attachments.length === 0)) {
            return reply.status(400).send({ message: 'Content or attachment is required' });
        }
        if (body.content && typeof body.content === 'string' && body.content.length > 2000) {
            return reply.status(400).send({ message: 'Pesan terlalu panjang. Maksimal 2.000 karakter.' });
        }
        const clientKey = body.senderId || req.ip || 'anon';
        const now = Date.now();
        if (!messageRateLimitMap[clientKey]) messageRateLimitMap[clientKey] = [];
        messageRateLimitMap[clientKey] = messageRateLimitMap[clientKey].filter(t => now - t < 5000);
        if (messageRateLimitMap[clientKey].length >= 5) {
            return reply.status(429).send({ message: 'Terlalu cepat mengirim pesan. Harap tunggu beberapa detik.' });
        }
        messageRateLimitMap[clientKey].push(now);

        const ds = await getDb();
        // DM Block Enforcement
        if (ds && dbReady && typeof channelId === 'string' && channelId.startsWith('dm-')) {
            try {
                const senderId = getReqUserId(req) || body.senderId;
                const rest = channelId.slice(3);
                let peerId = null;
                if (senderId && rest.startsWith(`${senderId}-`)) {
                    peerId = rest.slice(senderId.length + 1);
                } else if (senderId && rest.endsWith(`-${senderId}`)) {
                    peerId = rest.slice(0, rest.length - senderId.length - 1);
                } else if (rest && rest !== senderId) {
                    peerId = rest;
                }
                if (senderId && peerId) {
                    const blockedRows = await ds.query(
                        'SELECT 1 FROM anticeil_blocked_users WHERE (user_id = $1 AND blocked_user_id = $2) OR (user_id = $2 AND blocked_user_id = $1) LIMIT 1',
                        [senderId, peerId]
                    );
                    if (blockedRows && blockedRows.length > 0) {
                        return reply.status(403).send({
                            message: 'Pesan tidak dapat dikirim karena salah satu pengguna memblokir.',
                        });
                    }
                }
            } catch (e) {}
        }

        // AutoMod & Colony Safety Interceptor
        if (ds && dbReady) {
            try {
                const chRows = await ds.query('SELECT hub_id FROM anticeil_community_channels WHERE id = $1 LIMIT 1', [channelId]);
                if (chRows && chRows.length > 0) {
                    const targetHubId = chRows[0].hub_id;
                    const hubRows = await ds.query('SELECT safety_settings FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                    if (hubRows && hubRows.length > 0 && hubRows[0].safety_settings) {
                        const safety = typeof hubRows[0].safety_settings === 'string' ? JSON.parse(hubRows[0].safety_settings) : hubRows[0].safety_settings;
                        const rawContent = (body.content || '').toLowerCase();
                        const senderRole = body.senderRole || 'member';

                        // 1. Restrict @everyone / @here mentions
                        if (safety.autoMod?.blockEveryoneMentions && (rawContent.includes('@everyone') || rawContent.includes('@here'))) {
                            if (senderRole !== 'owner' && senderRole !== 'admin') {
                                return reply.status(400).send({
                                    message: 'Pesan diblokir oleh AutoMod: penyebutan @everyone dibatasi untuk moderator.'
                                });
                            }
                        }

                        // 2. Custom Blocklist keywords check
                        const blocklist = safety.autoMod?.customBlocklist || [];
                        if (blocklist.length > 0) {
                            const matchedKeyword = blocklist.find(kw => kw && rawContent.includes(kw.toLowerCase()));
                            if (matchedKeyword) {
                                await recordAuditLog(ds, targetHubId, 'AUTOMOD_BLOCK', 'AutoMod', body.senderName || 'Member', {
                                    keyword: matchedKeyword,
                                    channelId
                                });
                                if (app.io) {
                                    app.io.emit('COMMUNITY_SAFETY_ALERT', {
                                        type: 'AUTOMOD_BLOCK',
                                        hubId: targetHubId,
                                        channelId,
                                        senderName: body.senderName,
                                        matchedKeyword,
                                        timestamp: new Date().toISOString()
                                    });
                                }
                                return reply.status(400).send({
                                    message: `Pesan diblokir oleh AutoMod: mengandung frasa terlarang ("${matchedKeyword}").`
                                });
                            }
                        }

                        // 3. Severe Profanity filter
                        if (safety.autoMod?.blockSevereProfanity) {
                            const severeWords = ['anjing', 'bangsat', 'babi', 'kontol', 'memek', 'ngentot', 'fuck', 'bitch', 'asshole'];
                            const matchedProfanity = severeWords.find(w => rawContent.includes(w));
                            if (matchedProfanity) {
                                return reply.status(400).send({
                                    message: 'Pesan diblokir oleh AutoMod: mengandung kata-kata tidak pantas.'
                                });
                            }
                        }

                        // 4. Repeated Spam Protection
                        if (safety.autoMod?.blockSpamRepeated && body.content) {
                            const spamKey = `${clientKey}_${channelId}`;
                            const lastEntry = messageLastContentMap[spamKey];
                            if (lastEntry && lastEntry.content === body.content && (now - lastEntry.time < 5000)) {
                                return reply.status(400).send({
                                    message: 'Pesan diblokir oleh AutoMod: pengiriman pesan berulang terdeteksi (Spam Protection).'
                                });
                            }
                            messageLastContentMap[spamKey] = { content: body.content, time: now };
                        }

                        // 5. External Invite Links Filter
                        if (safety.dmSpamProtection?.filterInvites) {
                            const inviteRegex = /(discord\.(gg|com\/invite)|t\.me\/joinchat|t\.me\/[a-zA-Z0-9_]+)/i;
                            if (inviteRegex.test(body.content || '')) {
                                if (senderRole !== 'owner' && senderRole !== 'admin') {
                                    return reply.status(400).send({
                                        message: 'Pesan diblokir: tautan undangan komunitas luar tidak diizinkan oleh kebijakan keamanan server.'
                                    });
                                }
                            }
                        }

                        // 6. Restrict File Uploads for Unverified Members
                        if (safety.permissions?.disableUploadsUnverified && body.attachments && body.attachments.length > 0) {
                            if (senderRole === 'member') {
                                return reply.status(403).send({
                                    message: 'Unggahan file dinonaktifkan untuk anggota biasa oleh kebijakan keamanan server.'
                                });
                            }
                        }
                    }
                }
            } catch (e) {}
        }

        const id = `msg-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const newMessage = {
            id,
            channelId,
            senderId: body.senderId || 'anon-user',
            senderName: body.senderName || 'Pengguna Anticeil',
            senderEmail: body.senderEmail || 'user@anticeil.com',
            senderAvatar: body.senderAvatar || null,
            senderRole: body.senderRole || 'member',
            content: body.content || '',
            createdAt: new Date().toISOString(),
            attachments: body.attachments || [],
            reactions: {},
            replyTo: body.replyTo || null
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_messages (id, channel_id, sender_id, sender_name, sender_email, sender_avatar, sender_role, content, attachments, reactions, created_at, reply_to) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
                    [
                        id,
                        channelId,
                        newMessage.senderId,
                        newMessage.senderName,
                        newMessage.senderEmail,
                        newMessage.senderAvatar,
                        newMessage.senderRole,
                        newMessage.content,
                        JSON.stringify(newMessage.attachments),
                        JSON.stringify(newMessage.reactions),
                        newMessage.createdAt,
                        newMessage.replyTo ? JSON.stringify(newMessage.replyTo) : null
                    ]
                );
            } catch (e) {}
        }
        if (!memoryMessages[channelId]) memoryMessages[channelId] = [];
        memoryMessages[channelId].push(newMessage);

        if (app.io) {
            app.io.emit('COMMUNITY_CHAT_MESSAGE', newMessage);
        }
        return newMessage;
    };

    const deleteMessageHandler = async (req) => {
        await ensureTables();
        const { id } = req.params;
        const scope = String(req.query?.scope || req.body?.scope || 'everyone').toLowerCase();
        const reqUserId = getReqUserId(req);
        let channelId = null;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const found = await ds.query('SELECT channel_id FROM anticeil_community_messages WHERE id = $1', [id]);
                if (found && found[0]) {
                    channelId = found[0].channel_id;
                }
                if (scope === 'me' && reqUserId && reqUserId !== 'default-user') {
                    await ds.query(
                        `INSERT INTO anticeil_message_hides (message_id, user_id, hidden_at)
                         VALUES ($1, $2, NOW())
                         ON CONFLICT (message_id, user_id) DO NOTHING`,
                        [id, reqUserId]
                    );
                    if (app.io) {
                        app.io.emit('COMMUNITY_MESSAGE_DELETED', { id, channelId, deletedForUserId: reqUserId });
                    }
                    return { success: true, id, channelId, scope: 'me' };
                }
                await ds.query('DELETE FROM anticeil_community_messages WHERE id = $1', [id]);
                await ds.query('DELETE FROM anticeil_message_hides WHERE message_id = $1', [id]);
            } catch (e) {}
        }
        for (const ch in memoryMessages) {
            const idx = memoryMessages[ch].findIndex(m => m.id === id);
            if (idx >= 0) {
                channelId = ch;
                memoryMessages[ch].splice(idx, 1);
                break;
            }
        }
        if (app.io) {
            app.io.emit('COMMUNITY_MESSAGE_DELETED', { id, channelId });
        }
        return { success: true, id, channelId, scope: 'everyone' };
    };

    const clearDmHistoryHandler = async (req, reply) => {
        await ensureTables();
        const { channelId } = req.params || {};
        const peerId = req.query?.peerId ? String(req.query.peerId) : '';
        const userId = getReqUserId(req);
        if (!channelId || !String(channelId).startsWith('dm-')) {
            return reply.status(400).send({ message: 'Hanya riwayat DM yang dapat dihapus dari endpoint ini.' });
        }
        if (!userId || userId === 'default-user') {
            return reply.status(401).send({ message: 'Unauthorized' });
        }
        const candidateIds = new Set([String(channelId)]);
        if (peerId) {
            const sorted = [String(userId), peerId].sort();
            candidateIds.add(`dm-${sorted[0]}-${sorted[1]}`);
            candidateIds.add(`dm-${userId}-${peerId}`);
            candidateIds.add(`dm-${peerId}-${userId}`);
            candidateIds.add(`dm-${peerId}`);
            candidateIds.add(`dm-${userId}`);
        }
        const idsArr = Array.from(candidateIds);
        const ds = await getDb();
        let permanentlyDeleted = false;
        if (ds && dbReady) {
            try {
                for (const chId of idsArr) {
                    await ds.query(
                        `INSERT INTO anticeil_dm_clears (channel_id, user_id, cleared_at)
                         VALUES ($1, $2, NOW())
                         ON CONFLICT (channel_id, user_id)
                         DO UPDATE SET cleared_at = NOW()`,
                        [chId, String(userId)]
                    );
                }
                if (peerId) {
                    const clearCheck = await ds.query(
                        `SELECT
                            MAX(CASE WHEN user_id = $2 THEN cleared_at END) AS my_cleared,
                            MAX(CASE WHEN user_id = $3 THEN cleared_at END) AS peer_cleared
                         FROM anticeil_dm_clears
                         WHERE channel_id = ANY($1) AND user_id IN ($2, $3)`,
                        [idsArr, String(userId), peerId]
                    );
                    const myCleared = clearCheck?.[0]?.my_cleared;
                    const peerCleared = clearCheck?.[0]?.peer_cleared;
                    if (myCleared && peerCleared) {
                        const cutoff = new Date(myCleared) < new Date(peerCleared) ? myCleared : peerCleared;
                        await ds.query(
                            'DELETE FROM anticeil_community_messages WHERE channel_id = ANY($1) AND created_at <= $2',
                            [idsArr, cutoff]
                        );
                        permanentlyDeleted = true;
                    }
                }
            } catch (e) {
                app.log.error({ e }, '[clearDmHistoryHandler] Error clearing DM history');
            }
        }
        if (permanentlyDeleted) {
            for (const chId of idsArr) {
                if (memoryMessages[chId]) {
                    delete memoryMessages[chId];
                }
            }
        }
        if (app.io) {
            app.io.emit('COMMUNITY_DM_HISTORY_CLEARED', { channelId: String(channelId), candidateIds: idsArr, clearedBy: userId });
        }
        return reply.send({ success: true, channelId, clearedIds: idsArr, permanentlyDeleted });
    };

    const toggleReactionHandler = async (req) => {
        await ensureTables();
        const { id } = req.params;
        const { emoji, userId = 'me' } = req.body || {};
        let reactions = {};
        let channelId = null;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const found = await ds.query('SELECT channel_id, reactions FROM anticeil_community_messages WHERE id = $1', [id]);
                if (found && found[0]) {
                    channelId = found[0].channel_id;
                    const raw = found[0].reactions;
                    reactions = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
                }
            } catch (e) {}
        }
        if (!channelId) {
            for (const ch in memoryMessages) {
                const msg = memoryMessages[ch].find(m => m.id === id);
                if (msg) {
                    channelId = ch;
                    reactions = { ...(msg.reactions || {}) };
                    break;
                }
            }
        }
        if (emoji) {
            const list = reactions[emoji] || [];
            if (list.includes(userId)) {
                reactions[emoji] = list.filter(u => u !== userId);
                if (reactions[emoji].length === 0) delete reactions[emoji];
            } else {
                reactions[emoji] = [...list, userId];
            }
        }
        if (ds && dbReady) {
            try {
                await ds.query('UPDATE anticeil_community_messages SET reactions = $1 WHERE id = $2', [JSON.stringify(reactions), id]);
            } catch (e) {}
        }
        if (channelId && memoryMessages[channelId]) {
            const msg = memoryMessages[channelId].find(m => m.id === id);
            if (msg) msg.reactions = reactions;
        }
        if (app.io) {
            app.io.emit('COMMUNITY_REACTION_UPDATED', { id, channelId, reactions });
        }
        return { id, channelId, reactions };
    };

    // --- PINNED MESSAGES HANDLERS ---
    const getPinsHandler = async (req) => {
        await ensureTables();
        const { channelId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_community_messages WHERE channel_id = $1 AND is_pinned = true ORDER BY pinned_at DESC LIMIT 50',
                    [channelId]
                );
                return (rows || []).map(r => ({
                    id: r.id,
                    channelId: r.channel_id,
                    senderId: r.sender_id,
                    senderName: r.sender_name,
                    senderEmail: r.sender_email,
                    senderAvatar: r.sender_avatar || null,
                    senderRole: r.sender_role || 'member',
                    content: r.content,
                    createdAt: (r.created_at instanceof Date) ? r.created_at.toISOString() : String(r.created_at),
                    attachments: typeof r.attachments === 'string' ? JSON.parse(r.attachments || '[]') : (r.attachments || []),
                    reactions: typeof r.reactions === 'string' ? JSON.parse(r.reactions || '{}') : (r.reactions || {}),
                    isPinned: true,
                    pinnedAt: r.pinned_at ? ((r.pinned_at instanceof Date) ? r.pinned_at.toISOString() : String(r.pinned_at)) : null,
                    pinnedBy: r.pinned_by || null,
                    replyTo: typeof r.reply_to === 'string' ? JSON.parse(r.reply_to || 'null') : (r.reply_to || null)
                }));
            } catch (e) {}
        }
        const memList = memoryMessages[channelId] || [];
        return memList.filter(m => m.isPinned);
    };

    const togglePinHandler = async (req, reply) => {
        await ensureTables();
        const { id, messageId, channelId: paramChannelId } = req.params;
        const targetId = id || messageId || req.body?.messageId;
        const body = req.body || {};
        const userName = body.userName || 'Admin';
        const channelId = body.channelId || paramChannelId;
        const ds = await getDb();
        let updatedMsg = null;

        if (ds && dbReady && targetId) {
            try {
                const found = await ds.query('SELECT * FROM anticeil_community_messages WHERE id = $1', [targetId]);
                if (found && found.length > 0) {
                    const row = found[0];
                    const nextPinned = !row.is_pinned;
                    const now = new Date();
                    const pinnedAt = nextPinned ? now.toISOString() : null;
                    const pinnedBy = nextPinned ? userName : null;

                    await ds.query(
                        'UPDATE anticeil_community_messages SET is_pinned = $1, pinned_at = $2, pinned_by = $3, updated_at = $4 WHERE id = $5',
                        [nextPinned, pinnedAt, pinnedBy, now.toISOString(), targetId]
                    );

                    updatedMsg = {
                        id: row.id,
                        channelId: row.channel_id,
                        senderId: row.sender_id,
                        senderName: row.sender_name,
                        senderEmail: row.sender_email,
                        senderAvatar: row.sender_avatar || null,
                        senderRole: row.sender_role || 'member',
                        content: row.content,
                        createdAt: (row.created_at instanceof Date) ? row.created_at.toISOString() : String(row.created_at),
                        attachments: typeof row.attachments === 'string' ? JSON.parse(row.attachments || '[]') : (row.attachments || []),
                        reactions: typeof row.reactions === 'string' ? JSON.parse(row.reactions || '{}') : (row.reactions || {}),
                        isPinned: nextPinned,
                        pinnedAt,
                        pinnedBy,
                    };
                }
            } catch (e) {}
        }

        if (!updatedMsg && targetId) {
            for (const chId in memoryMessages) {
                const list = memoryMessages[chId];
                for (let i = 0; i < list.length; i++) {
                    if (list[i].id === targetId) {
                        list[i].isPinned = !list[i].isPinned;
                        list[i].pinnedAt = list[i].isPinned ? new Date().toISOString() : null;
                        list[i].pinnedBy = list[i].isPinned ? userName : null;
                        updatedMsg = list[i];
                        break;
                    }
                }
                if (updatedMsg) break;
            }
        }

        if (!updatedMsg) {
            return reply.status(404).send({ message: 'Message not found' });
        }

        if (updatedMsg) {
            await recordAuditLog(
                ds,
                updatedMsg.channelId,
                updatedMsg.isPinned ? 'MESSAGE_PINNED' : 'MESSAGE_UNPINNED',
                userName,
                updatedMsg.id,
                { content: (updatedMsg.content || '').slice(0, 60) }
            );
        }

        if (app.io && updatedMsg) {
            app.io.emit('COMMUNITY_MESSAGE_PINNED', updatedMsg);
            if (!updatedMsg.isPinned) {
                app.io.emit('COMMUNITY_MESSAGE_UNPINNED', updatedMsg);
            }
            app.io.emit('COMMUNITY_MESSAGE_UPDATED', updatedMsg);
        }
        return updatedMsg;
    };

    const claimGiftHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const body = req.body || {};
        const userName = body.userName || 'You';
        const ds = await getDb();
        let updatedMsg = null;

        if (ds && dbReady && id) {
            try {
                const found = await ds.query('SELECT * FROM anticeil_community_messages WHERE id = $1', [id]);
                if (found && found.length > 0) {
                    const row = found[0];
                    let attachments = typeof row.attachments === 'string' ? JSON.parse(row.attachments || '[]') : (row.attachments || []);
                    attachments = attachments.map(att => {
                        if (att.type === 'gift') {
                            return {
                                ...att,
                                giftData: {
                                    ...(att.giftData || {}),
                                    claimed: true,
                                    claimedBy: userName,
                                    claimedAt: new Date().toISOString()
                                }
                            };
                        }
                        return att;
                    });
                    await ds.query('UPDATE anticeil_community_messages SET attachments = $1 WHERE id = $2', [JSON.stringify(attachments), id]);
                    updatedMsg = {
                        id: row.id,
                        channelId: row.channel_id,
                        attachments
                    };
                }
            } catch (e) {}
        }
        if (app.io && updatedMsg) {
            app.io.emit('COMMUNITY_GIFT_CLAIMED', updatedMsg);
        }
        return { success: true, messageId: id, claimedBy: userName };
    };

    // --- CHANNEL NOTIFICATIONS HANDLERS ---
    const getChannelNotificationsHandler = async (req) => {
        await ensureTables();
        const { channelId } = req.params;
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_channel_notifications WHERE user_id = $1 AND channel_id = $2',
                    [userId, channelId]
                );
                if (rows && rows.length > 0) {
                    const r = rows[0];
                    return {
                        channelId: r.channel_id,
                        userId: r.user_id,
                        level: r.level || 'all',
                        isMuted: Boolean(r.is_muted),
                        muteDuration: r.mute_duration || null,
                        mutedUntil: r.muted_until ? ((r.muted_until instanceof Date) ? r.muted_until.toISOString() : String(r.muted_until)) : null
                    };
                }
            } catch (e) {}
        }
        return { channelId, isMuted: false, level: 'all', mutedUntil: null };
    };

    const updateChannelNotificationsHandler = async (req) => {
        await ensureTables();
        const { channelId } = req.params;
        const userId = req.body?.userId || getReqUserId(req);
        const { level = 'all', isMuted = false, muteDuration = null, mutedUntil = null } = req.body || {};
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_channel_notifications (user_id, channel_id, level, is_muted, mute_duration, muted_until, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, NOW())
                    ON CONFLICT (user_id, channel_id) DO UPDATE SET
                        level = EXCLUDED.level,
                        is_muted = EXCLUDED.is_muted,
                        mute_duration = EXCLUDED.mute_duration,
                        muted_until = EXCLUDED.muted_until,
                        updated_at = NOW()
                `, [userId, channelId, level, isMuted, muteDuration, mutedUntil]);
            } catch (e) {}
        }
        return { success: true, channelId, level, isMuted, muteDuration, mutedUntil };
    };

    // --- SERVER CUSTOM EMOJIS & STICKERS HANDLERS ---
    const getHubEmojisHandler = async (req) => {
        await ensureTables();
        const { hubId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_server_emojis WHERE hub_id = $1 ORDER BY created_at DESC', [hubId]);
                return (rows || []).map(r => ({
                    id: r.id,
                    hubId: r.hub_id,
                    name: r.name,
                    code: r.code,
                    url: r.url,
                    createdAt: r.created_at
                }));
            } catch (e) {}
        }
        return [];
    };

    const createHubEmojiHandler = async (req) => {
        await ensureTables();
        const { hubId } = req.params;
        const { name, code, url } = req.body || {};
        const id = `emj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const ds = await getDb();
        if (ds && dbReady && name && url) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_server_emojis (id, hub_id, name, code, url, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
                    [id, hubId, name, code || `:${name}:`, url]
                );
            } catch (e) {}
        }
        return { success: true, id, hubId, name, code: code || `:${name}:`, url };
    };

    const getHubStickersHandler = async (req) => {
        await ensureTables();
        const { hubId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_server_stickers WHERE hub_id = $1 ORDER BY created_at DESC', [hubId]);
                return (rows || []).map(r => ({
                    id: r.id,
                    hubId: r.hub_id,
                    name: r.name,
                    url: r.url,
                    tags: typeof r.tags === 'string' ? JSON.parse(r.tags || '[]') : (r.tags || []),
                    createdAt: r.created_at
                }));
            } catch (e) {}
        }
        return [];
    };

    const createHubStickerHandler = async (req) => {
        await ensureTables();
        const { hubId } = req.params;
        const { name, url, tags = [] } = req.body || {};
        const id = `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const ds = await getDb();
        if (ds && dbReady && name && url) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_server_stickers (id, hub_id, name, url, tags, created_at) VALUES ($1, $2, $3, $4, $5, NOW())',
                    [id, hubId, name, url, JSON.stringify(tags)]
                );
            } catch (e) {}
        }
        return { success: true, id, hubId, name, url, tags };
    };

    const deleteHubStickerHandler = async (req) => {
        await ensureTables();
        const { stickerId } = req.params;
        const ds = await getDb();
        if (ds && dbReady && stickerId) {
            try {
                await ds.query('DELETE FROM anticeil_community_server_stickers WHERE id = $1', [stickerId]);
            } catch (e) {}
        }
        if (app.io) app.io.emit('COMMUNITY_STICKER_DELETED', { stickerId });
        return { success: true, id: stickerId };
    };

    const deleteHubEmojiHandler = async (req) => {
        await ensureTables();
        const { emojiId } = req.params;
        const ds = await getDb();
        if (ds && dbReady && emojiId) {
            try {
                await ds.query('DELETE FROM anticeil_community_server_emojis WHERE id = $1', [emojiId]);
            } catch (e) {}
        }
        if (app.io) app.io.emit('COMMUNITY_EMOJI_DELETED', { emojiId });
        return { success: true, id: emojiId };
    };

    // --- SOUNDBOARD HANDLERS ---
    const defaultColonySounds = [
        { id: 'def_airhorn', name: 'Airhorn', emoji: '🎺', volume: 0.8, soundType: 'airhorn' },
        { id: 'def_quack', name: 'Quack', emoji: '🦆', volume: 0.7, soundType: 'quack' },
        { id: 'def_tada', name: 'Tada 🎉', emoji: '🎉', volume: 0.8, soundType: 'tada' },
        { id: 'def_bonk', name: 'Bonk', emoji: '💥', volume: 0.9, soundType: 'bonk' },
        { id: 'def_ding', name: 'Bell Ding', emoji: '🔔', volume: 0.7, soundType: 'ding' },
    ];

    const getHubSoundsHandler = async (req) => {
        await ensureTables();
        const { hubId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_server_sounds WHERE hub_id = $1 ORDER BY created_at ASC', [hubId]);
                if (rows && rows.length > 0) {
                    return rows.map(r => ({
                        id: r.id,
                        hubId: r.hub_id,
                        name: r.name,
                        emoji: r.emoji || '🔊',
                        volume: Number(r.volume || 1.0),
                        url: r.sound_url,
                        soundType: r.sound_type || 'synthesized',
                        createdAt: r.created_at
                    }));
                }
            } catch (e) {}
        }
        if (memorySounds[hubId] && memorySounds[hubId].length > 0) return memorySounds[hubId];
        return defaultColonySounds.map(s => ({ ...s, hubId }));
    };

    const createHubSoundHandler = async (req, reply) => {
        await ensureTables();
        const { hubId } = req.params;
        const { name, emoji = '🔊', volume = 1.0, url, soundType = 'synthesized' } = req.body || {};
        if (!name) return reply.status(400).send({ message: 'Nama suara wajib diisi' });

        const id = `snd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const soundItem = {
            id,
            hubId,
            name,
            emoji,
            volume: Number(volume || 1.0),
            url: url || null,
            soundType,
            createdAt: new Date().toISOString()
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_server_sounds (id, hub_id, name, emoji, volume, sound_url, sound_type, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())',
                    [id, hubId, name, emoji, volume, url || null, soundType]
                );
            } catch (e) {}
        }
        if (!memorySounds[hubId]) memorySounds[hubId] = [...defaultColonySounds.map(s => ({ ...s, hubId }))];
        memorySounds[hubId].push(soundItem);
        if (app.io) app.io.emit('COMMUNITY_SOUND_CREATED', { hubId, sound: soundItem });
        return reply.status(201).send(soundItem);
    };

    const deleteHubSoundHandler = async (req) => {
        await ensureTables();
        const { soundId } = req.params;
        const ds = await getDb();
        if (ds && dbReady && soundId) {
            try {
                await ds.query('DELETE FROM anticeil_community_server_sounds WHERE id = $1', [soundId]);
            } catch (e) {}
        }
        for (const hid of Object.keys(memorySounds)) {
            memorySounds[hid] = memorySounds[hid].filter(s => s.id !== soundId);
        }
        if (app.io) app.io.emit('COMMUNITY_SOUND_DELETED', { soundId });
        return { success: true, id: soundId };
    };

    const playHubSoundHandler = async (req) => {
        const { soundId } = req.params;
        const { hubId, channelId, name, emoji, url, soundType, volume } = req.body || {};
        const payload = {
            hubId: hubId || req.params.hubId,
            channelId: channelId || null,
            soundId,
            name: name || 'Sound',
            emoji: emoji || '🔊',
            url: url || null,
            soundType: soundType || (soundId.startsWith('def_') ? soundId.replace('def_', '') : 'synthesized'),
            volume: volume !== undefined ? Number(volume) : 1.0,
            triggeredBy: req.principal?.name || 'Member',
            timestamp: Date.now()
        };
        if (app.io) {
            app.io.emit('COMMUNITY_SOUNDBOARD_PLAYED', payload);
        }
        return { success: true, ...payload };
    };

    // --- GIF SEARCH & TRENDING HANDLER ---
    const searchGifsHandler = async (req) => {
        const query = req.query?.q || '';
        const limit = parseInt(req.query?.limit || '20', 10);
        const catalog = [
            { id: 'g1', title: 'Happy Dance Celebration', url: 'https://media.giphy.com/media/3o7TKSjRrfIPjeiVyM/giphy.gif', previewUrl: 'https://media.giphy.com/media/3o7TKSjRrfIPjeiVyM/200w.gif', category: 'dance' },
            { id: 'g2', title: 'Celebration Birthday', url: 'https://media.giphy.com/media/10hO3rDNqqg2Xe/giphy.gif', previewUrl: 'https://media.giphy.com/media/10hO3rDNqqg2Xe/200w.gif', category: 'happy-birthday' },
            { id: 'g3', title: 'Cute Cat Laugh LOL', url: 'https://media.giphy.com/media/MDJ9IbxxvDUQM/giphy.gif', previewUrl: 'https://media.giphy.com/media/MDJ9IbxxvDUQM/200w.gif', category: 'lol' },
            { id: 'g4', title: 'Laughing Dog LOL', url: 'https://media.giphy.com/media/10yXFkBJ0MwGQg/giphy.gif', previewUrl: 'https://media.giphy.com/media/10yXFkBJ0MwGQg/200w.gif', category: 'lol' },
            { id: 'g5', title: 'Bear Wave Hello', url: 'https://media.giphy.com/media/VbEC9WchxkiWTL5PFo/giphy.gif', previewUrl: 'https://media.giphy.com/media/VbEC9WchxkiWTL5PFo/200w.gif', category: 'hello' },
            { id: 'g6', title: 'Tom Hanks Wave Hello', url: 'https://media.giphy.com/media/xT9IgG50Fb7Mi0prBC/giphy.gif', previewUrl: 'https://media.giphy.com/media/xT9IgG50Fb7Mi0prBC/200w.gif', category: 'hello' },
            { id: 'g7', title: 'Warm Hug Love', url: 'https://media.giphy.com/media/KztT2c4uNxKKBosTht/giphy.gif', previewUrl: 'https://media.giphy.com/media/KztT2c4uNxKKBosTht/200w.gif', category: 'love' },
            { id: 'g8', title: 'Gamer Rage Smash', url: 'https://media.giphy.com/media/8vUEXZA2me7vnuUvrs/giphy.gif', previewUrl: 'https://media.giphy.com/media/8vUEXZA2me7vnuUvrs/200w.gif', category: 'gaming' },
            { id: 'g9', title: 'Mind Blown Reaction', url: 'https://media.giphy.com/media/xT0xeJpnrWC4XWblEk/giphy.gif', previewUrl: 'https://media.giphy.com/media/xT0xeJpnrWC4XWblEk/200w.gif', category: 'reaction' },
            { id: 'g10', title: 'Applause Great Job', url: 'https://media.giphy.com/media/l3q2XhfQ8oCkm1GhO/giphy.gif', previewUrl: 'https://media.giphy.com/media/l3q2XhfQ8oCkm1GhO/200w.gif', category: 'clap' },
            { id: 'g11', title: 'Thumbs Up Cool', url: 'https://media.giphy.com/media/111ebonMs90YLu/giphy.gif', previewUrl: 'https://media.giphy.com/media/111ebonMs90YLu/200w.gif', category: 'reaction' },
            { id: 'g12', title: 'Victory Groove Dance', url: 'https://media.giphy.com/media/artj92V8o75VPL7AeQ/giphy.gif', previewUrl: 'https://media.giphy.com/media/artj92V8o75VPL7AeQ/200w.gif', category: 'dance' },
            { id: 'g13', title: 'Gaming Victory Royale', url: 'https://media.giphy.com/media/3oKIPnAiaMCws8nOsE/giphy.gif', previewUrl: 'https://media.giphy.com/media/3oKIPnAiaMCws8nOsE/200w.gif', category: 'gaming' },
            { id: 'g14', title: 'Thank You Heart Love', url: 'https://media.giphy.com/media/3oEdva9BUHPIs2SkGk/giphy.gif', previewUrl: 'https://media.giphy.com/media/3oEdva9BUHPIs2SkGk/200w.gif', category: 'love' }
        ];
        if (!query) return catalog.slice(0, limit);
        const lower = query.toLowerCase();
        const filtered = catalog.filter(g => g.title.toLowerCase().includes(lower) || g.category.toLowerCase().includes(lower));
        return (filtered.length > 0 ? filtered : catalog).slice(0, limit);
    };

    // --- CHANNEL READS & UNREAD COUNTS HANDLERS ---
    const memoryChannelReads = {};

    const markChannelReadHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { channelId } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_community_channel_reads (user_id, channel_id, last_read_at)
                    VALUES ($1, $2, NOW())
                    ON CONFLICT (user_id, channel_id)
                    DO UPDATE SET last_read_at = NOW()
                `, [userId, channelId]);
            } catch (e) {
                console.error('Failed to update channel read timestamp:', e);
            }
        }
        memoryChannelReads[`${userId}_${channelId}`] = Date.now();
        if (app.io) {
            app.io.emit('COMMUNITY_CHANNEL_READ', { userId, channelId, readAt: new Date().toISOString() });
        }
        return reply.send({ success: true, channelId, userId });
    };

    const getUnreadCountsHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        const counts = {
            anticeil: 0,
            servers: {},
            friends: {},
            channels: {},
            total: 0
        };

        if (ds && dbReady) {
            try {
                // 1. Calculate unread messages from database where message was created after user's last_read_at
                const rows = await ds.query(`
                    SELECT 
                        m.channel_id,
                        c.hub_id,
                        c.category,
                        c.is_direct_message,
                        c.dm_user_id,
                        COUNT(m.id)::int AS unread_count
                    FROM anticeil_community_messages m
                    LEFT JOIN anticeil_community_channels c 
                        ON c.id = m.channel_id
                    LEFT JOIN anticeil_community_channel_reads r 
                        ON r.channel_id = m.channel_id AND r.user_id = $1
                    WHERE m.sender_id != $1
                      AND (r.last_read_at IS NULL OR m.created_at > r.last_read_at)
                    GROUP BY m.channel_id, c.hub_id, c.category, c.is_direct_message, c.dm_user_id
                `, [userId]);

                let totalDmUnread = 0;

                for (const r of (rows || [])) {
                    const count = parseInt(r.unread_count, 10) || 0;
                    if (count <= 0) continue;

                    const chId = r.channel_id;
                    const hubId = r.hub_id || 'anticeil';
                    const isDm = r.is_direct_message || r.category === 'DIRECT MESSAGES' || chId.startsWith('dm-');

                    counts.channels[chId] = (counts.channels[chId] || 0) + count;
                    counts.total += count;

                    if (isDm) {
                        totalDmUnread += count;
                        let friendId = r.dm_user_id;
                        if (!friendId && chId.startsWith('dm-')) {
                            const parts = chId.slice(3).split('-');
                            friendId = parts.find(p => p !== userId) || parts[0];
                        }
                        if (friendId) {
                            counts.friends[friendId] = (counts.friends[friendId] || 0) + count;
                            counts.friends[`dm-${friendId}`] = (counts.friends[`dm-${friendId}`] || 0) + count;
                        }
                    } else if (hubId && hubId !== 'anticeil') {
                        counts.servers[hubId] = (counts.servers[hubId] || 0) + count;
                    }
                }

                // 2. Add unread direct notifications for anticeil logo
                let unreadNotifs = 0;
                try {
                    const notifRows = await ds.query(`
                        SELECT COUNT(*)::int AS count
                        FROM anticeil_notifications
                        WHERE (user_id = $1 OR user_id = 'all')
                          AND is_read = FALSE
                    `, [userId]);
                    unreadNotifs = parseInt(notifRows?.[0]?.count, 10) || 0;
                } catch (e) {}

                counts.anticeil = totalDmUnread + unreadNotifs;

                const flatMap = {
                    anticeil: counts.anticeil,
                    ...counts.servers,
                    ...counts.friends,
                    ...counts.channels
                };

                return reply.send({
                    success: true,
                    counts,
                    unreadCounts: flatMap
                });
            } catch (e) {
                console.error('Error calculating database unread counts:', e);
            }
        }

        // In-memory fallback calculation
        try {
            let totalDmUnread = 0;
            for (const chId in memoryMessages) {
                const msgs = memoryMessages[chId] || [];
                const lastRead = memoryChannelReads[`${userId}_${chId}`] || 0;
                const unread = msgs.filter(m => m.senderId !== userId && new Date(m.createdAt).getTime() > lastRead).length;
                if (unread > 0) {
                    counts.channels[chId] = unread;
                    counts.total += unread;
                    if (chId.startsWith('dm-')) {
                        totalDmUnread += unread;
                        const friendId = chId.replace('dm-', '');
                        counts.friends[friendId] = (counts.friends[friendId] || 0) + unread;
                        counts.friends[`dm-${friendId}`] = (counts.friends[`dm-${friendId}`] || 0) + unread;
                    }
                }
            }
            counts.anticeil = totalDmUnread;
            return reply.send({
                success: true,
                counts,
                unreadCounts: {
                    anticeil: counts.anticeil,
                    ...counts.servers,
                    ...counts.friends,
                    ...counts.channels
                }
            });
        } catch (e) {}

        return reply.send({ success: true, counts, unreadCounts: { anticeil: 0 } });
    };

    // --- MEMBERS HANDLER ---
    const getMembersHandler = async (req) => {
        const ds = await getDb();
        const platformId = await resolvePlatformId(req, ds);
        let projectId = req.query?.projectId;
        if (!projectId && req.principal?.projectId) {
            projectId = req.principal.projectId;
        }
        if (!projectId) {
            try {
                const auth = req.headers && req.headers.authorization;
                if (auth && auth.startsWith('Bearer ')) {
                    const parts = auth.substring(7).split('.');
                    if (parts.length === 3) {
                        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                        if (payload && payload.projectId) projectId = payload.projectId;
                    }
                }
            } catch (e) {}
        }

        if (ds) {
            try {
                const users = await ds.query(`
                    SELECT 
                        u.id, 
                        u."platformRole", 
                        ui."firstName", 
                        ui."lastName", 
                        ui.email, 
                        ui."imageUrl",
                        pm_info."projectRoleName"
                    FROM "user" u
                    LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                    LEFT JOIN LATERAL (
                        SELECT pr.name as "projectRoleName"
                        FROM "project_member" pm
                        LEFT JOIN "project_role" pr ON pm."projectRoleId" = pr.id
                        WHERE pm."userId" = u.id AND (pm."projectId" = $2 OR $2 IS NULL)
                        ORDER BY 
                            CASE 
                                WHEN pr.name = 'Admin' THEN 1
                                WHEN pr.name = 'Editor' THEN 2
                                WHEN pr.name = 'Viewer' THEN 3
                                ELSE 4
                            END ASC
                        LIMIT 1
                    ) pm_info ON true
                    WHERE u."platformId" = $1 OR $1 IS NULL
                    ORDER BY 
                        CASE 
                            WHEN u."platformRole" = 'ADMIN' THEN 1
                            WHEN u."platformRole" = 'OPERATOR' THEN 2
                            WHEN pm_info."projectRoleName" = 'Admin' THEN 3
                            WHEN pm_info."projectRoleName" = 'Editor' THEN 4
                            WHEN pm_info."projectRoleName" = 'Viewer' THEN 5
                            ELSE 6
                        END ASC,
                        ui."firstName" ASC
                    LIMIT 200
                `, [platformId, projectId || null]);

                let boostersSet = new Set();
                let subscriptionsMap = {};
                try {
                    const boosterRows = await ds.query('SELECT DISTINCT user_id FROM anticeil_community_boosters');
                    for (const b of boosterRows || []) {
                        if (b.user_id) boostersSet.add(b.user_id);
                    }
                    const subRows = await ds.query("SELECT user_id, plan_id FROM anticeil_user_subscriptions WHERE status = 'active'");
                    for (const s of subRows || []) {
                        if (s.user_id) subscriptionsMap[s.user_id] = s.plan_id;
                    }
                } catch (err) {}

                return (users || []).map(u => {
                    let role = 'member';
                    let roleLabel = 'Anggota Platform';

                    if (u.platformRole === 'ADMIN') {
                        role = 'platform_admin';
                        roleLabel = 'Admin Platform';
                    } else if (u.platformRole === 'OPERATOR') {
                        role = 'platform_operator';
                        roleLabel = 'Operator Platform';
                    } else if (u.projectRoleName === 'Admin') {
                        role = 'project_admin';
                        roleLabel = 'Admin Proyek';
                    } else if (u.projectRoleName === 'Editor') {
                        role = 'project_editor';
                        roleLabel = 'Editor Proyek';
                    } else if (u.projectRoleName === 'Viewer') {
                        role = 'project_viewer';
                        roleLabel = 'Viewer Proyek';
                    }

                    return {
                        id: u.id,
                        name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email || 'User',
                        email: u.email || '',
                        avatar: u.imageUrl || null,
                        role,
                        roleLabel,
                        platformRole: u.platformRole,
                        projectRole: u.projectRoleName || null,
                        isBooster: Boolean(boostersSet.has(u.id)),
                        subscriptionPlan: subscriptionsMap[u.id] || 'free',
                        status: 'online'
                    };
                });
            } catch (e) {
                return [];
            }
        }
        return [];
    };

    // --- BOT WEBHOOK HANDLER (For external automations, Activepieces Pieces, cURL, GitHub Actions) ---
    const botWebhookHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const body = req.body || {};
        const content = typeof body.content === 'string' ? body.content.trim() : (body.message ? String(body.message).trim() : '');
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];

        if (!content && attachments.length === 0) {
            return reply.status(400).send({
                success: false,
                message: 'Pesan kosong: harus menyertakan "content" teks atau "attachments".',
                documentation: 'Kirim POST JSON ke /api/v1/community/webhook atau /api/v1/messages/webhook',
                examplePayload: {
                    content: "Halo dari Activepieces automation! 🚀",
                    channel: "general",
                    botName: "Anticeil Bot",
                    botAvatar: "https://api.dicebear.com/7.x/bottts/svg?seed=AnticeilBot"
                }
            });
        }

        console.log('[Anticeil Bot Webhook] Incoming webhook call:', {
            query: req.query,
            body: {
                channel: body.channel,
                channelId: body.channelId,
                hubId: body.hubId,
                botName: body.botName,
                content: content ? `${content.substring(0, 40)}...` : '<empty>'
            }
        });

        const platformId = await resolvePlatformId(req, ds);
        const queryChannelId = req.query?.channelId;
        const queryHubId = req.query?.hubId;
        const rawTargetId = (queryChannelId && (!body.channelId || body.channelId === 'general'))
            ? queryChannelId
            : (body.channelId || queryChannelId);
        const rawTargetName = (body.channel && body.channel !== 'general') ? body.channel : (req.query?.channel || body.channel || rawTargetId);
        const hubId = (queryHubId && (!body.hubId || body.hubId === 'anticeil'))
            ? queryHubId
            : (body.hubId || queryHubId || 'anticeil');
        let targetChannel = null;

        if (ds && dbReady) {
            try {
                // Step A: If channelId is provided, find by exact ID first (primary key is globally unique)
                if (rawTargetId) {
                    let rows = await ds.query(
                        'SELECT * FROM anticeil_community_channels WHERE id = $1 LIMIT 1',
                        [rawTargetId]
                    );
                    if (rows && rows[0]) {
                        targetChannel = rows[0];
                    }
                }

                // Step B: If not found by ID, try finding by channel name
                if (!targetChannel && (rawTargetName || rawTargetId)) {
                    const cleanSearchName = String(rawTargetName || rawTargetId).replace(/^#/, '').toLowerCase().trim().replace(/[^a-z0-9-_]/g, '-');
                    const rawCleanName = String(rawTargetName || rawTargetId).replace(/^#/, '').toLowerCase().trim();

                    if (hubId) {
                        let rows = await ds.query(
                            'SELECT * FROM anticeil_community_channels WHERE hub_id = $1 AND (LOWER(name) = $2 OR LOWER(name) = $3 OR id = $4) LIMIT 1',
                            [hubId, cleanSearchName, rawCleanName, rawTargetId || '']
                        );
                        if (rows && rows[0]) {
                            targetChannel = rows[0];
                        }
                    }

                    // Step C: Fallback search by name across all channels
                    if (!targetChannel) {
                        let rows = await ds.query(
                            'SELECT * FROM anticeil_community_channels WHERE LOWER(name) = $1 OR LOWER(name) = $2 OR id = $3 LIMIT 1',
                            [cleanSearchName, rawCleanName, rawTargetId || '']
                        );
                        if (rows && rows[0]) {
                            targetChannel = rows[0];
                        }
                    }
                }
            } catch (e) {
                app.log.error({ e }, '[Bot Webhook] Error resolving channel from DB');
            }
        }

        // Check memoryChannels if not found in db
        if (!targetChannel) {
            const cleanTarget = String(rawTargetName || rawTargetId || '').replace(/^#/, '').toLowerCase().trim();
            targetChannel = memoryChannels.find(c =>
                (rawTargetId && c.id === rawTargetId) ||
                (cleanTarget && c.name.toLowerCase() === cleanTarget)
            );
        }

        // 2. Prevent duplicate channels: Only auto-create if NO channel matches anywhere
        if (!targetChannel) {
            const rawName = String(rawTargetName || rawTargetId || 'general').replace(/^#/, '').trim() || 'general';
            const cleanName = rawName.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'general';

            // Check if ANY channel exists with this name (e.g. general, alerts, etc.)
            if (ds && dbReady) {
                try {
                    let existingRows = await ds.query(
                        'SELECT * FROM anticeil_community_channels WHERE LOWER(name) = $1 OR id = $2 ORDER BY created_at ASC LIMIT 1',
                        [cleanName, rawName]
                    );
                    if (existingRows && existingRows[0]) {
                        targetChannel = existingRows[0];
                    }
                } catch (e) {}
            }
            if (!targetChannel) {
                targetChannel = memoryChannels.find(c => c.name.toLowerCase() === cleanName || c.id === rawName);
            }

            // Still not found? Only now create a new channel
            if (!targetChannel) {
                const newChannelId = `ch-${cleanName}-${Date.now().toString(36)}`;
                
                const newChannelObj = {
                    id: newChannelId,
                    name: cleanName,
                    description: `Saluran bot otomatis untuk #${cleanName}`,
                    category: 'CHANNELS',
                    hub_id: hubId,
                    is_direct_message: false,
                    platform_id: platformId
                };

                if (ds && dbReady) {
                    try {
                        await ds.query(
                            'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING',
                            [newChannelObj.id, newChannelObj.name, newChannelObj.description, newChannelObj.category, newChannelObj.hub_id, false, platformId]
                        );
                    } catch (e) {}
                }

                const formattedNewChannel = {
                    id: newChannelObj.id,
                    name: newChannelObj.name,
                    description: newChannelObj.description,
                    category: newChannelObj.category,
                    hubId: newChannelObj.hub_id,
                    isDirectMessage: false
                };

                memoryChannels.push(formattedNewChannel);
                targetChannel = formattedNewChannel;
                console.log('[Anticeil Bot Webhook] Channel did not exist, created new channel:', newChannelId, cleanName);

                if (app.io) {
                    app.io.emit('COMMUNITY_CHANNEL_CREATED', formattedNewChannel);
                }
            }
        }

        console.log('[Anticeil Bot Webhook] Target channel resolved to:', {
            id: targetChannel.id,
            name: targetChannel.name,
            hubId: targetChannel.hubId || targetChannel.hub_id || 'anticeil'
        });

        const channelId = targetChannel.id;
        const botName = String(body.botName || body.senderName || 'Anticeil Bot').trim();
        const cleanBotSlug = botName.toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 30) || 'automasi';
        const botId = `bot-${cleanBotSlug}`;
        const msgId = `msg-bot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const nowIso = new Date().toISOString();

        const newMessage = {
            id: msgId,
            channelId,
            senderId: botId,
            senderName: botName,
            senderEmail: body.senderEmail || `${cleanBotSlug}@anticeil.internal`,
            senderAvatar: body.botAvatar || body.senderAvatar || null,
            senderRole: 'bot',
            content,
            createdAt: nowIso,
            attachments,
            reactions: {},
            replyTo: body.replyTo || null
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_messages (id, channel_id, sender_id, sender_name, sender_email, sender_avatar, sender_role, content, attachments, reactions, created_at, reply_to) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
                    [
                        newMessage.id,
                        newMessage.channelId,
                        newMessage.senderId,
                        newMessage.senderName,
                        newMessage.senderEmail,
                        newMessage.senderAvatar,
                        newMessage.senderRole,
                        newMessage.content,
                        JSON.stringify(newMessage.attachments),
                        JSON.stringify(newMessage.reactions),
                        newMessage.createdAt,
                        newMessage.replyTo ? JSON.stringify(newMessage.replyTo) : null
                    ]
                );
            } catch (e) {
                app.log.error({ e }, '[Bot Webhook] Failed to insert message to DB');
            }
        }

        if (!memoryMessages[channelId]) memoryMessages[channelId] = [];
        memoryMessages[channelId].push(newMessage);

        if (app.io) {
            app.io.emit('COMMUNITY_CHAT_MESSAGE', newMessage);
        }

        return reply.status(201).send({
            success: true,
            channel: {
                id: targetChannel.id,
                name: targetChannel.name,
                hubId: targetChannel.hubId || targetChannel.hub_id || 'anticeil'
            },
            message: newMessage
        });
    };

    // --- AUDIT LOG HELPER ---
    async function recordAuditLog(ds, hubId, action, actorName, targetName = '', details = {}) {
        const id = `audit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const detailsStr = typeof details === 'string' ? details : JSON.stringify(details || {});
        const entry = {
            id,
            hubId,
            action,
            actorName: actorName || 'Admin',
            targetName: targetName || '',
            details: typeof details === 'object' ? details : {},
            createdAt: new Date().toISOString()
        };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_audit_log (id, hub_id, action, actor_name, target_name, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                    [id, hubId, action, entry.actorName, entry.targetName, detailsStr, entry.createdAt]
                );
            } catch (e) {}
        }
        if (!memoryAuditLog[hubId]) memoryAuditLog[hubId] = [];
        memoryAuditLog[hubId].unshift(entry);
        if (memoryAuditLog[hubId].length > 100) memoryAuditLog[hubId].pop();
        if (app.io) {
            app.io.emit('COMMUNITY_AUDIT_LOG_ENTRY', entry);
        }
        return entry;
    }

    // --- HUBS (SERVERS) HANDLERS ---
    const getHubsHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const platformId = await resolvePlatformId(req, ds);
        const userId = req.query?.userId || getReqUserId(req);
        const isAll = req.query?.all === 'true' || req.query?.all === true;

        if (ds && dbReady) {
            try {
                let query = '';
                let params = [];
                const countSub = `(SELECT COUNT(DISTINCT mc.user_id)::int FROM anticeil_community_members mc WHERE mc.hub_id = h.id) as members_count`;
                if (isAll) {
                    query = `SELECT h.*, ${countSub} FROM anticeil_community_hubs h ORDER BY h.created_at ASC`;
                } else if (userId && userId !== 'default-user') {
                    query = `
                        SELECT DISTINCT h.*, 
                            ${countSub},
                            CASE 
                                WHEN h.owner_id = $1 THEN 'owner'
                                WHEN m.role IS NOT NULL THEN m.role
                                ELSE 'member'
                            END as user_role
                        FROM anticeil_community_hubs h
                        LEFT JOIN anticeil_community_members m ON m.hub_id = h.id AND m.user_id = $1
                        WHERE h.id = 'anticeil'
                           OR h.owner_id = $1
                           OR m.user_id = $1
                        ORDER BY h.created_at ASC
                    `;
                    params = [userId];
                } else {
                    query = `SELECT h.*, ${countSub} FROM anticeil_community_hubs h WHERE h.id = 'anticeil' ORDER BY h.created_at ASC`;
                }
                const rows = await ds.query(query, params);
                if (rows && rows.length > 0) {
                    return rows.map(r => {
                        const realCount = Number(r.members_count || 0) > 0 ? Number(r.members_count) : (r.owner_id ? 1 : 0);
                        return {
                        id: r.id,
                        name: r.name,
                        iconType: r.icon_type || 'code',
                        initials: r.initials || (r.name || 'SV').slice(0, 2).toUpperCase(),
                        description: r.description || '',
                        inviteCode: r.invite_code,
                        color: r.color || 'bg-indigo-600',
                        iconUrl: r.icon_url || null,
                        serverBannerUrl: r.server_banner_url || null,
                        role: r.user_role || (r.owner_id && userId && r.owner_id === userId ? 'owner' : (r.id === 'anticeil' ? 'owner' : 'member')),
                        ownerId: r.owner_id || null,
                        isPublic: r.is_public !== false,
                        visibility: r.visibility || 'public',
                        membersCount: realCount,
                        onlineCount: realCount,
                        tags: r.tags ? (typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags) : ['komunitas'],
                        emojis: r.emojis ? (typeof r.emojis === 'string' ? JSON.parse(r.emojis) : r.emojis) : [],
                        boostsCount: Number(r.boosts_count || 0),
                        boostTier: Number(r.boost_tier || 0),
                        onboarding: r.onboarding ? (typeof r.onboarding === 'string' ? JSON.parse(r.onboarding) : r.onboarding) : { enabled: false },
                        safetySettings: r.safety_settings ? (typeof r.safety_settings === 'string' ? JSON.parse(r.safety_settings) : r.safety_settings) : undefined,
                        serverTag: r.server_tag ? (typeof r.server_tag === 'string' ? JSON.parse(r.server_tag) : r.server_tag) : undefined,
                        accessSettings: r.access_settings ? (typeof r.access_settings === 'string' ? JSON.parse(r.access_settings) : r.access_settings) : undefined,
                        installedApps: r.installed_apps ? (typeof r.installed_apps === 'string' ? JSON.parse(r.installed_apps) : r.installed_apps) : []
                        };
                    });
                }
            } catch (e) {
                console.error('[getHubsHandler] Error querying hubs:', e);
            }
        }
        if (memoryHubs.length > 0) {
            if (isAll) return memoryHubs;
            if (userId && userId !== 'default-user') {
                return memoryHubs.filter(h => h.id === 'anticeil' || h.ownerId === userId || (h.members && h.members.includes(userId)));
            }
            return memoryHubs.filter(h => h.id === 'anticeil');
        }
        return [{
            id: 'anticeil',
            name: 'Pesan Langsung',
            iconType: 'logo',
            initials: 'DM',
            description: 'Saluran pesan langsung untuk obrolan pribadi dengan rekan tim.',
            role: 'owner',
            color: 'bg-indigo-600',
            tags: ['komunitas', 'anticeil'],
            emojis: [{ id: '1', name: 'rocket', char: '🚀' }],
            boostsCount: 0,
            boostTier: 0
        }];
    };

    const getDiscoverColoniesHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { q, category } = req.query || {};
        let hubs = [];

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    `SELECT h.*, 
                        COUNT(DISTINCT m.user_id)::int as members_count
                     FROM anticeil_community_hubs h
                     LEFT JOIN anticeil_community_members m ON m.hub_id = h.id
                     WHERE h.id != 'anticeil'
                       AND COALESCE(h.is_public, true) = true
                       AND COALESCE(h.visibility, 'public') != 'private'
                     GROUP BY h.id
                     ORDER BY h.boosts_count DESC, h.created_at ASC`
                );
                if (rows && rows.length > 0) {
                    hubs = rows.map(r => {
                        const realCount = Number(r.members_count || 0) > 0 ? Number(r.members_count) : (r.owner_id ? 1 : 0);
                        return {
                            id: r.id,
                            name: r.name,
                            iconType: r.icon_type || 'code',
                            initials: r.initials || (r.name || 'SV').slice(0, 2).toUpperCase(),
                            description: r.description || '',
                            inviteCode: r.invite_code,
                            color: r.color || 'bg-indigo-600',
                            iconUrl: r.icon_url || null,
                            serverBannerUrl: r.server_banner_url || null,
                            ownerId: r.owner_id || null,
                            isPublic: r.is_public !== false,
                            visibility: r.visibility || 'public',
                            role: 'member',
                            tags: r.tags ? (typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags) : ['komunitas'],
                            emojis: r.emojis ? (typeof r.emojis === 'string' ? JSON.parse(r.emojis) : r.emojis) : [],
                            boostsCount: Number(r.boosts_count || 0),
                            boostTier: Number(r.boost_tier || 0),
                            membersCount: realCount,
                            onlineCount: realCount,
                            verified: Number(r.boost_tier || 0) >= 1 || (r.tags && r.tags.includes('verified'))
                        };
                    });
                }
            } catch (e) {}
        }

        if (hubs.length === 0 && !(ds && dbReady)) {
            hubs = memoryHubs.filter(h => h.id !== 'anticeil' && h.isPublic !== false && h.visibility !== 'private').map(h => ({
                ...h,
                membersCount: 1,
                onlineCount: 1,
                verified: false,
            }));
        }

        // Apply filters
        let filtered = hubs;
        if (q && typeof q === 'string') {
            const cleanQ = q.toLowerCase();
            filtered = filtered.filter(h =>
                h.name.toLowerCase().includes(cleanQ) ||
                (h.description && h.description.toLowerCase().includes(cleanQ)) ||
                (h.tags && h.tags.some(t => t.toLowerCase().includes(cleanQ)))
            );
        }
        if (category && category !== 'all') {
            const cleanCat = category.toLowerCase();
            filtered = filtered.filter(h =>
                (h.tags && h.tags.some(t => t.toLowerCase().includes(cleanCat))) ||
                (h.description && h.description.toLowerCase().includes(cleanCat))
            );
        }

        return reply.send(filtered);
    };

    const getTemplateHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { code } = req.params;
        if (!code) return reply.status(400).send({ message: 'Template code is required' });

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_colony_templates WHERE code = $1 LIMIT 1',
                    [code]
                );
                if (rows && rows.length > 0) {
                    const r = rows[0];
                    return reply.send({
                        code: r.code,
                        hubId: r.hub_id,
                        name: r.name,
                        description: r.description,
                        creatorName: r.creator_name,
                        usageCount: Number(r.usage_count || 0),
                        blueprint: typeof r.blueprint === 'string' ? JSON.parse(r.blueprint) : r.blueprint,
                        createdAt: r.created_at,
                        updatedAt: r.updated_at
                    });
                }
            } catch (e) {
                app.log.error({ e }, '[Colony Template] Error getting template');
            }
        }
        return reply.status(404).send({ message: 'Template tidak ditemukan' });
    };

    const createOrSyncTemplateHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, colonyId } = req.params;
        const targetHubId = hubId || colonyId;
        const body = req.body || {};
        const templateName = body.name || 'Server Template';
        const templateDesc = body.description || '';
        const code = body.code || `tpl-${targetHubId.substring(0, 6)}`;
        const creatorName = req.principal?.name || 'Admin';

        let blueprint = { channels: [], categories: [], roles: [] };

        if (ds && dbReady) {
            try {
                const channels = await ds.query(
                    'SELECT id, name, description, category, type FROM anticeil_community_channels WHERE hub_id = $1 ORDER BY created_at ASC',
                    [targetHubId]
                );
                const roles = await ds.query(
                    'SELECT id, name, color, permissions, position FROM anticeil_community_roles WHERE hub_id = $1 ORDER BY position ASC',
                    [targetHubId]
                );
                blueprint = {
                    name: templateName,
                    description: templateDesc,
                    channels: (channels || []).map(c => ({
                        name: c.name,
                        description: c.description || '',
                        category: c.category || 'CHANNELS',
                        type: c.type || 'text'
                    })),
                    roles: (roles || []).map(r => ({
                        name: r.name,
                        color: r.color,
                        permissions: typeof r.permissions === 'string' ? JSON.parse(r.permissions || '[]') : r.permissions,
                        position: r.position
                    }))
                };

                const templateSettings = {
                    name: templateName,
                    description: templateDesc,
                    code,
                    lastSyncedAt: new Date().toISOString()
                };

                await ds.query(
                    `INSERT INTO anticeil_colony_templates (code, hub_id, name, description, creator_name, blueprint, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
                     ON CONFLICT (code) DO UPDATE SET
                        name = EXCLUDED.name,
                        description = EXCLUDED.description,
                        blueprint = EXCLUDED.blueprint,
                        updated_at = NOW()`,
                    [code, targetHubId, templateName, templateDesc, creatorName, JSON.stringify(blueprint)]
                );

                await ds.query(
                    'UPDATE anticeil_community_hubs SET template_settings = $1, updated_at = NOW() WHERE id = $2',
                    [JSON.stringify(templateSettings), targetHubId]
                );

                await recordAuditLog(ds, targetHubId, 'TEMPLATE_SYNC', creatorName, templateName, { code });

                return reply.send({
                    success: true,
                    code,
                    templateSettings,
                    blueprint
                });
            } catch (e) {
                app.log.error({ e }, '[Colony Template] Error syncing template');
            }
        }

        return reply.status(500).send({ message: 'Gagal menyinkronkan template server' });
    };

    const deleteTemplateHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, colonyId } = req.params;
        const targetHubId = hubId || colonyId;

        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_colony_templates WHERE hub_id = $1', [targetHubId]);
                await ds.query("UPDATE anticeil_community_hubs SET template_settings = '{}', updated_at = NOW() WHERE id = $1", [targetHubId]);
                await recordAuditLog(ds, targetHubId, 'TEMPLATE_DELETE', req.principal?.name || 'Admin', targetHubId);
                return reply.send({ success: true });
            } catch (e) {
                app.log.error({ e }, '[Colony Template] Error deleting template');
            }
        }
        return reply.send({ success: false });
    };

    const useTemplateHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { code } = req.params;
        const body = req.body || {};
        const newServerName = body.name || 'Server Baru';
        const platformId = await resolvePlatformId(req, ds);
        const creatorId = req.principal?.id || 'admin';

        if (ds && dbReady) {
            try {
                const tRows = await ds.query('SELECT * FROM anticeil_colony_templates WHERE code = $1 LIMIT 1', [code]);
                if (!tRows || tRows.length === 0) {
                    return reply.status(404).send({ message: 'Template tidak ditemukan' });
                }
                const tpl = tRows[0];
                const blueprint = typeof tpl.blueprint === 'string' ? JSON.parse(tpl.blueprint) : tpl.blueprint;

                // Create new hub
                const newHubId = `hub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const initials = (newServerName || 'SV').slice(0, 2).toUpperCase();
                const inviteCode = Math.random().toString(36).slice(2, 8).toUpperCase();

                await ds.query(
                    `INSERT INTO anticeil_community_hubs (id, name, description, icon_type, initials, invite_code, color, tags, emojis, boosts_count, boost_tier, platform_id)
                     VALUES ($1, $2, $3, 'code', $4, $5, 'bg-emerald-600', '["komunitas","template"]', '[]', 0, 0, $6)`,
                    [newHubId, newServerName, tpl.description || '', initials, inviteCode, platformId]
                );

                // Add creator as owner member
                await ds.query(
                    `INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label, platform_id)
                     VALUES ($1, $2, $3, 'owner', 'Pemilik', $4)`,
                    [`mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, newHubId, creatorId, platformId]
                );

                // Create blueprint channels
                const createdChannels = [];
                const bChannels = blueprint.channels && blueprint.channels.length > 0 ? blueprint.channels : [{ name: 'general', category: 'CHANNELS', type: 'text' }];

                for (let i = 0; i < bChannels.length; i++) {
                    const ch = bChannels[i];
                    const chId = `ch_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`;
                    await ds.query(
                        `INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, type, platform_id)
                         VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7)`,
                        [chId, ch.name, ch.description || '', ch.category || 'CHANNELS', newHubId, ch.type || 'text', platformId]
                    );
                    createdChannels.push({
                        id: chId,
                        name: ch.name,
                        description: ch.description || '',
                        category: ch.category || 'CHANNELS',
                        hubId: newHubId,
                        type: ch.type || 'text'
                    });
                }

                // Increment usage count
                await ds.query('UPDATE anticeil_colony_templates SET usage_count = usage_count + 1 WHERE code = $1', [code]);

                const newHub = {
                    id: newHubId,
                    name: newServerName,
                    description: tpl.description || '',
                    initials,
                    inviteCode,
                    color: 'bg-emerald-600',
                    role: 'owner',
                    channels: createdChannels
                };

                if (app.io) {
                    app.io.emit('COMMUNITY_HUB_CREATED', newHub);
                }

                return reply.status(201).send(newHub);
            } catch (e) {
                app.log.error({ e }, '[Colony Template] Error instantiating server from template');
            }
        }

        return reply.status(500).send({ message: 'Gagal membuat server dari template' });
    };

    const createHubHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const platformId = await resolvePlatformId(req, ds);
        const { name, description = '', color = 'bg-indigo-600', icon = 'code', iconUrl = null, tags = [], emojis = [] } = req.body || {};
        if (!name) return reply.status(400).send({ message: 'Nama server wajib diisi' });

        const id = req.body?.id || `hub_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const initials = (name || 'SV').slice(0, 2).toUpperCase();
        const inviteCode = Math.random().toString(36).slice(2, 8).toUpperCase();
        const userId = req.body?.ownerId || req.body?.userId || getReqUserId(req) || 'default-user';
        const isPublic = req.body?.isPublic !== undefined ? Boolean(req.body.isPublic) : (req.body?.visibility === 'public');
        const hub = {
            id,
            name,
            description,
            iconType: icon || 'code',
            initials,
            inviteCode,
            color,
            iconUrl,
            role: 'owner',
            ownerId: userId,
            isPublic,
            visibility: isPublic ? 'public' : 'private',
            tags: tags.length ? tags : ['komunitas'],
            emojis: emojis.length ? emojis : [{ id: '1', name: 'rocket', char: '🚀' }],
            boostsCount: 0,
            boostTier: 0,
            platformId
        };

        const defaultChannelId = `ch-${Date.now().toString(36)}-general`;
        const defaultChannel = {
            id: defaultChannelId,
            name: 'general',
            description: `Saluran obrolan umum untuk server ${name}`,
            category: 'CHANNELS',
            hubId: id,
            type: 'text',
            isDirectMessage: false,
            platformId
        };
        const defaultVoiceId = `ch-${Date.now().toString(36)}-voice`;
        const defaultVoiceChannel = {
            id: defaultVoiceId,
            name: 'General',
            description: `Saluran suara & video untuk server ${name}`,
            category: 'CHANNELS',
            hubId: id,
            type: 'voice',
            isDirectMessage: false,
            platformId
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_hubs (id, name, description, icon_type, initials, icon_url, invite_code, color, tags, emojis, boosts_count, boost_tier, platform_id, owner_id, is_public, visibility) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)',
                    [hub.id, hub.name, hub.description, hub.iconType, hub.initials, hub.iconUrl, hub.inviteCode, hub.color, JSON.stringify(hub.tags), JSON.stringify(hub.emojis), 0, 0, platformId, userId, isPublic, hub.visibility]
                );
                await ds.query(
                    'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                    [defaultChannel.id, defaultChannel.name, defaultChannel.description, defaultChannel.category, defaultChannel.hubId, false, platformId, 'text', false]
                );
                await ds.query(
                    'INSERT INTO anticeil_community_channels (id, name, description, category, hub_id, is_direct_message, platform_id, type, is_private) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (id) DO NOTHING',
                    [defaultVoiceChannel.id, defaultVoiceChannel.name, defaultVoiceChannel.description, defaultVoiceChannel.category, defaultVoiceChannel.hubId, false, platformId, 'voice', false]
                );
                await ds.query(
                    'INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label, platform_id) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING',
                    [`${id}_${userId}`, id, userId, 'owner', 'Pemilik', platformId]
                );
            } catch (e) {
                console.error('[createHubHandler] Error inserting hub & member:', e);
            }
        }
        memoryHubs.push(hub);
        memoryChannels.push(defaultChannel, defaultVoiceChannel);
        await recordAuditLog(ds, id, 'HUB_CREATED', req.principal?.name || 'Admin', name);
        if (app.io && isPublic) {
            app.io.emit('COMMUNITY_COLONY_DISCOVER_UPDATED', { colony: hub });
        }
        return reply.status(201).send({
            ...hub,
            defaultChannel
        });
    };

    const updateHubHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id } = req.params;
        const platformId = await resolvePlatformId(req, ds);
        const { name, description, color, icon, iconUrl, serverBannerUrl, tags, emojis, boostsCount, boostTier, onboarding, safetySettings, serverTag, accessSettings, installedApps } = req.body || {};

        if (ds && dbReady) {
            try {
                await ds.query('ALTER TABLE anticeil_community_hubs ADD COLUMN IF NOT EXISTS server_banner_url TEXT').catch(() => {});
                await ds.query(
                    `UPDATE anticeil_community_hubs SET
                        name = COALESCE($1, name),
                        description = COALESCE($2, description),
                        color = COALESCE($3, color),
                        icon_type = COALESCE($4, icon_type),
                        icon_url = COALESCE($5, icon_url),
                        server_banner_url = CASE WHEN $17::boolean THEN $18 ELSE server_banner_url END,
                        tags = CASE WHEN $6::text IS NOT NULL THEN $6 ELSE tags END,
                        emojis = CASE WHEN $7::text IS NOT NULL THEN $7 ELSE emojis END,
                        boosts_count = COALESCE($8, boosts_count),
                        boost_tier = COALESCE($9, boost_tier),
                        onboarding = CASE WHEN $10::text IS NOT NULL THEN $10 ELSE onboarding END,
                        safety_settings = CASE WHEN $11::text IS NOT NULL THEN $11 ELSE safety_settings END,
                        server_tag = CASE WHEN $12::text IS NOT NULL THEN $12 ELSE server_tag END,
                        access_settings = CASE WHEN $13::text IS NOT NULL THEN $13 ELSE access_settings END,
                        installed_apps = CASE WHEN $14::text IS NOT NULL THEN $14 ELSE installed_apps END,
                        updated_at = NOW()
                     WHERE id = $15 AND (platform_id = $16 OR platform_id IS NULL)`,
                    [
                        name || null,
                        description !== undefined ? description : null,
                        color || null,
                        icon || null,
                        iconUrl !== undefined ? iconUrl : null,
                        tags ? JSON.stringify(tags) : null,
                        emojis ? JSON.stringify(emojis) : null,
                        typeof boostsCount === 'number' ? boostsCount : null,
                        typeof boostTier === 'number' ? boostTier : null,
                        onboarding !== undefined ? (typeof onboarding === 'string' ? onboarding : JSON.stringify(onboarding)) : null,
                        safetySettings !== undefined ? (typeof safetySettings === 'string' ? safetySettings : JSON.stringify(safetySettings)) : null,
                        serverTag !== undefined ? (typeof serverTag === 'string' ? serverTag : JSON.stringify(serverTag)) : null,
                        accessSettings !== undefined ? (typeof accessSettings === 'string' ? accessSettings : JSON.stringify(accessSettings)) : null,
                        installedApps !== undefined ? (typeof installedApps === 'string' ? installedApps : JSON.stringify(installedApps)) : null,
                        id,
                        platformId,
                        serverBannerUrl !== undefined,
                        serverBannerUrl ? serverBannerUrl : null
                    ]
                );
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === id);
        if (idx >= 0) {
            if (name) memoryHubs[idx].name = name;
            if (description !== undefined) memoryHubs[idx].description = description;
            if (color) memoryHubs[idx].color = color;
            if (iconUrl !== undefined) memoryHubs[idx].iconUrl = iconUrl;
            if (serverBannerUrl !== undefined) memoryHubs[idx].serverBannerUrl = serverBannerUrl || null;
            if (tags) memoryHubs[idx].tags = tags;
            if (emojis) memoryHubs[idx].emojis = emojis;
            if (typeof boostsCount === 'number') memoryHubs[idx].boostsCount = boostsCount;
            if (typeof boostTier === 'number') memoryHubs[idx].boostTier = boostTier;
            if (onboarding !== undefined) memoryHubs[idx].onboarding = onboarding;
            if (safetySettings !== undefined) memoryHubs[idx].safetySettings = safetySettings;
            if (serverTag !== undefined) memoryHubs[idx].serverTag = serverTag;
            if (accessSettings !== undefined) memoryHubs[idx].accessSettings = accessSettings;
            if (installedApps !== undefined) memoryHubs[idx].installedApps = installedApps;
        }

        await recordAuditLog(ds, id, 'HUB_UPDATED', req.principal?.name || 'Admin', name || id, { name, tags, emojis, onboarding, safetySettings, serverTag, accessSettings, installedApps });
        const updated = (idx >= 0 ? memoryHubs[idx] : { id, name, description, color, tags, emojis, boostsCount, boostTier, onboarding, safetySettings, serverTag, accessSettings, installedApps });
        if (app.io) app.io.emit('COMMUNITY_HUB_UPDATED', updated);
        return updated;
    };

    const getHubOnboardingHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetId = id || hubId || colonyId;
        if (ds && dbReady) {
            try {
                const res = await ds.query('SELECT onboarding FROM anticeil_community_hubs WHERE id = $1', [targetId]);
                if (res && res.length > 0 && res[0].onboarding) {
                    const parsed = typeof res[0].onboarding === 'string' ? JSON.parse(res[0].onboarding) : res[0].onboarding;
                    return reply.send(parsed);
                }
            } catch (e) {}
        }
        const hub = memoryHubs.find(h => h.id === targetId);
        return reply.send(hub?.onboarding || { enabled: false });
    };

    const updateHubOnboardingHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetId = id || hubId || colonyId;
        const onboarding = req.body || {};
        const onboardingJson = JSON.stringify(onboarding);

        if (ds && dbReady) {
            try {
                await ds.query(
                    'UPDATE anticeil_community_hubs SET onboarding = $1, updated_at = NOW() WHERE id = $2',
                    [onboardingJson, targetId]
                );
            } catch (e) {}
        }
        const idx = memoryHubs.findIndex(h => h.id === targetId);
        if (idx >= 0) {
            memoryHubs[idx].onboarding = onboarding;
        }
        await recordAuditLog(ds, targetId, 'ONBOARDING_UPDATED', req.principal?.name || 'Admin', targetId, onboarding);
        if (app.io) {
            app.io.emit('COMMUNITY_ONBOARDING_UPDATED', { hubId: targetId, onboarding });
            if (idx >= 0) app.io.emit('COMMUNITY_HUB_UPDATED', memoryHubs[idx]);
        }
        return reply.send({ success: true, onboarding });
    };

    const completeHubOnboardingHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetId = id || hubId || colonyId;
        const userId = req.principal?.id || req.body?.userId || 'guest';
        const userName = req.principal?.name || req.body?.userName || 'Member';
        const { answers, agreedRules } = req.body || {};

        await recordAuditLog(ds, targetId, 'MEMBER_ONBOARDED', userName, userId, { answers, agreedRules });
        if (app.io) {
            app.io.emit('COMMUNITY_MEMBER_ONBOARDED', { hubId: targetId, userId, userName, answers });
        }
        return reply.send({ success: true, message: 'Onboarding completed successfully' });
    };

    const getHubSafetyHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        const defaultSafety = {
            raidProtection: {
                captchaOnJoin: true,
                raidAlerts: true,
                autoPauseInvites: false
            },
            dmSpamProtection: {
                filterExplicitMedia: true,
                blockKnownSpam: true,
                rateLimitNewMembers: true,
                warnUnverifiedLinks: true,
                filterInvites: true
            },
            autoMod: {
                blockFlaggedWords: true,
                blockSevereProfanity: false,
                blockSpamRepeated: false,
                blockEveryoneMentions: false,
                customBlocklist: ['free nitro', 'crypto-airdrop', 'steam-gift-card']
            },
            permissions: {
                restrictEveryoneMention: true,
                disableUploadsUnverified: false,
                require2faModeration: false
            }
        };

        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT safety_settings FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (rows && rows.length > 0 && rows[0].safety_settings) {
                    const parsed = typeof rows[0].safety_settings === 'string' ? JSON.parse(rows[0].safety_settings) : rows[0].safety_settings;
                    return reply.send({ ...defaultSafety, ...parsed });
                }
            } catch (e) {}
        }
        return reply.send(defaultSafety);
    };

    const updateHubSafetyHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const safetyPayload = req.body || {};

        if (ds && dbReady) {
            try {
                await ds.query(
                    `UPDATE anticeil_community_hubs 
                     SET safety_settings = $1, updated_at = NOW() 
                     WHERE id = $2`,
                    [JSON.stringify(safetyPayload), targetHubId]
                );
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0) {
            memoryHubs[idx].safetySettings = safetyPayload;
        }

        await recordAuditLog(ds, targetHubId, 'SAFETY_SETTINGS_UPDATED', req.principal?.name || 'Admin', targetHubId, safetyPayload);
        if (app.io) {
            app.io.emit('COMMUNITY_SAFETY_UPDATED', { hubId: targetHubId, safetySettings: safetyPayload });
        }
        return reply.send(safetyPayload);
    };

    const getHubSafetyIncidentsHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    `SELECT * FROM anticeil_community_audit_log
                     WHERE hub_id = $1 AND action IN ('AUTOMOD_BLOCK', 'SAFETY_SETTINGS_UPDATED', 'RAID_ALERT', 'INVITES_PAUSED')
                     ORDER BY created_at DESC LIMIT 50`,
                    [targetHubId]
                );
                if (rows && rows.length > 0) {
                    return reply.send(rows.map(r => ({
                        id: r.id,
                        hubId: r.hub_id,
                        action: r.action,
                        actorName: r.actor_name,
                        targetName: r.target_name,
                        details: typeof r.details === 'string' ? JSON.parse(r.details) : (r.details || {}),
                        createdAt: r.created_at
                    })));
                }
            } catch (e) {}
        }
        return reply.send([]);
    };

    const getHubTagHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT server_tag FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (rows && rows.length > 0 && rows[0].server_tag) {
                    const parsed = typeof rows[0].server_tag === 'string' ? JSON.parse(rows[0].server_tag) : rows[0].server_tag;
                    return reply.send(parsed);
                }
            } catch (e) {}
        }
        return reply.send({ name: 'WUMP', badge: 'sword', color: '#14b8a6' });
    };

    const updateHubTagHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const tagPayload = req.body || {};

        if (ds && dbReady) {
            try {
                await ds.query(
                    `UPDATE anticeil_community_hubs 
                     SET server_tag = $1, updated_at = NOW() 
                     WHERE id = $2`,
                    [JSON.stringify(tagPayload), targetHubId]
                );
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0) {
            memoryHubs[idx].serverTag = tagPayload;
        }

        await recordAuditLog(ds, targetHubId, 'SERVER_TAG_UPDATED', req.principal?.name || 'Admin', targetHubId, tagPayload);
        if (app.io) {
            app.io.emit('COMMUNITY_TAG_UPDATED', { hubId: targetHubId, serverTag: tagPayload });
            app.io.emit('COMMUNITY_HUB_UPDATED', { id: targetHubId, serverTag: tagPayload });
        }
        return reply.send({ success: true, serverTag: tagPayload });
    };

    const getHubAccessHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        const defaultAccess = {
            joinMethod: 'invite_only',
            ageRestricted: false,
            rulesEnabled: true,
            rules: [
                'Be civil and respectful to all members.',
                'No spamming, advertising, or self-promotion without permission.',
                'Keep discussions in relevant channels.'
            ],
            questions: [
                'Kenapa Anda ingin bergabung dengan komunitas ini?',
                'Dari mana Anda mengetahui server kami?'
            ]
        };

        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT access_settings FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (rows && rows.length > 0 && rows[0].access_settings) {
                    const parsed = typeof rows[0].access_settings === 'string' ? JSON.parse(rows[0].access_settings) : rows[0].access_settings;
                    return reply.send({ ...defaultAccess, ...parsed });
                }
            } catch (e) {}
        }
        return reply.send(defaultAccess);
    };

    const updateHubAccessHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const accessPayload = req.body || {};

        if (ds && dbReady) {
            try {
                await ds.query(
                    `UPDATE anticeil_community_hubs 
                     SET access_settings = $1, updated_at = NOW() 
                     WHERE id = $2`,
                    [JSON.stringify(accessPayload), targetHubId]
                );
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0) {
            memoryHubs[idx].accessSettings = accessPayload;
        }

        await recordAuditLog(ds, targetHubId, 'ACCESS_SETTINGS_UPDATED', req.principal?.name || 'Admin', targetHubId, accessPayload);
        if (app.io) {
            app.io.emit('COMMUNITY_ACCESS_UPDATED', { hubId: targetHubId, accessSettings: accessPayload });
            app.io.emit('COMMUNITY_HUB_UPDATED', { id: targetHubId, accessSettings: accessPayload });
        }
        return reply.send({ success: true, accessSettings: accessPayload });
    };

    const getHubApplicationsHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_community_applications WHERE hub_id = $1 ORDER BY created_at DESC',
                    [targetHubId]
                );
                const list = (rows || []).map(r => ({
                    id: r.id,
                    hubId: r.hub_id,
                    userId: r.user_id,
                    userName: r.user_name,
                    userAvatar: r.user_avatar,
                    answers: typeof r.answers === 'string' ? JSON.parse(r.answers) : (r.answers || {}),
                    status: r.status,
                    createdAt: r.created_at
                }));
                return reply.send(list);
            } catch (e) {}
        }
        return reply.send([]);
    };

    const createHubApplicationHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const userId = req.principal?.id || (req.user && req.user.id) || req.body?.userId || 'guest';
        const userName = req.principal?.name || (req.user && req.user.name) || req.body?.userName || 'Calon Anggota';
        const userAvatar = req.body?.userAvatar || null;
        const answers = req.body?.answers || {};

        const appId = `app_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        if (ds && dbReady) {
            try {
                await ds.query(
                    `INSERT INTO anticeil_community_applications (id, hub_id, user_id, user_name, user_avatar, answers, status, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW(), NOW())`,
                    [appId, targetHubId, userId, userName, userAvatar, JSON.stringify(answers)]
                );
            } catch (e) {}
        }

        const appItem = {
            id: appId,
            hubId: targetHubId,
            userId,
            userName,
            userAvatar,
            answers,
            status: 'pending',
            createdAt: new Date().toISOString()
        };

        if (app.io) {
            app.io.emit('COMMUNITY_APPLICATION_SUBMITTED', appItem);
        }
        return reply.send({ success: true, application: appItem });
    };

    const approveHubApplicationHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId, appId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_community_applications WHERE id = $1 AND hub_id = $2 LIMIT 1',
                    [appId, targetHubId]
                );
                if (rows && rows.length > 0) {
                    const applicant = rows[0];
                    await ds.query(
                        'UPDATE anticeil_community_applications SET status = $1, updated_at = NOW() WHERE id = $2',
                        ['approved', appId]
                    );

                    const memId = `mem_${targetHubId}_${applicant.user_id}`;
                    await ds.query(
                        'INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (hub_id, user_id) DO NOTHING',
                        [memId, targetHubId, applicant.user_id, 'member', 'Anggota']
                    );

                    await recordAuditLog(ds, targetHubId, 'APPLICATION_APPROVED', req.principal?.name || 'Admin', applicant.user_name, { appId });
                    if (app.io) {
                        app.io.emit('COMMUNITY_APPLICATION_RESOLVED', { hubId: targetHubId, appId, status: 'approved' });
                        app.io.emit('COMMUNITY_MEMBER_JOINED', { hubId: targetHubId, userId: applicant.user_id });
                    }
                    return reply.send({ success: true, message: 'Permohonan berhasil disetujui' });
                }
            } catch (e) {}
        }
        return reply.status(404).send({ success: false, message: 'Permohonan tidak ditemukan' });
    };

    const rejectHubApplicationHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId, appId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                await ds.query(
                    'UPDATE anticeil_community_applications SET status = $1, updated_at = NOW() WHERE id = $2',
                    ['rejected', appId]
                );
                await recordAuditLog(ds, targetHubId, 'APPLICATION_REJECTED', req.principal?.name || 'Admin', appId);
                if (app.io) {
                    app.io.emit('COMMUNITY_APPLICATION_RESOLVED', { hubId: targetHubId, appId, status: 'rejected' });
                }
                return reply.send({ success: true, message: 'Permohonan berhasil ditolak' });
            } catch (e) {}
        }
        return reply.send({ success: true });
    };

    const getColonyAppsHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_colony_apps WHERE hub_id = $1 ORDER BY installed_at DESC',
                    [targetHubId]
                );
                if (rows && rows.length > 0) {
                    const apps = rows.map(r => ({
                        id: r.app_id,
                        name: r.name,
                        description: r.description || '',
                        category: r.category || 'Utilities',
                        icon: r.icon,
                        banner: r.banner,
                        badge: r.badge,
                        verified: Boolean(r.verified),
                        slashCommands: r.slash_commands ? (typeof r.slash_commands === 'string' ? JSON.parse(r.slash_commands) : r.slash_commands) : [],
                        permissions: r.permissions ? (typeof r.permissions === 'string' ? JSON.parse(r.permissions) : r.permissions) : [],
                        allowedChannels: r.allowed_channels ? (typeof r.allowed_channels === 'string' ? JSON.parse(r.allowed_channels) : r.allowed_channels) : [],
                        settings: r.settings ? (typeof r.settings === 'string' ? JSON.parse(r.settings) : r.settings) : {},
                        enabled: r.enabled !== false,
                        installedBy: r.installed_by || 'Admin',
                        installedAt: r.installed_at
                    }));
                    return reply.send(apps);
                }

                // Fallback to installed_apps in anticeil_community_hubs
                const hubRows = await ds.query('SELECT installed_apps FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (hubRows && hubRows.length > 0 && hubRows[0].installed_apps) {
                    const parsed = typeof hubRows[0].installed_apps === 'string' ? JSON.parse(hubRows[0].installed_apps) : hubRows[0].installed_apps;
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        return reply.send(parsed);
                    }
                }
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0 && Array.isArray(memoryHubs[idx].installedApps)) {
            return reply.send(memoryHubs[idx].installedApps);
        }
        return reply.send([]);
    };

    const installColonyAppHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId, appId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const body = req.body || {};

        const appData = {
            id: appId,
            name: body.name || appId,
            description: body.description || '',
            category: body.category || 'Utilities',
            icon: body.icon || '🤖',
            banner: body.banner || '',
            badge: body.badge || 'Colony Bot',
            verified: body.verified !== undefined ? Boolean(body.verified) : true,
            slashCommands: Array.isArray(body.slashCommands) ? body.slashCommands : (body.commands || []),
            permissions: Array.isArray(body.permissions) ? body.permissions : ['Send Messages', 'Embed Links', 'Use Slash Commands'],
            allowedChannels: Array.isArray(body.allowedChannels) ? body.allowedChannels : [],
            settings: body.settings || {},
            enabled: true,
            installedBy: req.principal?.name || 'Admin',
            installedAt: new Date().toISOString()
        };

        if (ds && dbReady) {
            try {
                const rowId = `app_${targetHubId}_${appId}`;
                await ds.query(
                    `INSERT INTO anticeil_colony_apps (
                        id, hub_id, app_id, name, description, category, icon, banner, badge, verified,
                        slash_commands, permissions, allowed_channels, settings, enabled, installed_by, installed_at, updated_at
                    ) VALUES (
                        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                        $11, $12, $13, $14, true, $15, NOW(), NOW()
                    )
                    ON CONFLICT (hub_id, app_id) DO UPDATE SET
                        name = EXCLUDED.name,
                        description = EXCLUDED.description,
                        category = EXCLUDED.category,
                        icon = EXCLUDED.icon,
                        banner = EXCLUDED.banner,
                        badge = EXCLUDED.badge,
                        verified = EXCLUDED.verified,
                        slash_commands = EXCLUDED.slash_commands,
                        permissions = EXCLUDED.permissions,
                        enabled = true,
                        updated_at = NOW()`,
                    [
                        rowId,
                        targetHubId,
                        appId,
                        appData.name,
                        appData.description,
                        appData.category,
                        appData.icon,
                        appData.banner,
                        appData.badge,
                        appData.verified,
                        JSON.stringify(appData.slashCommands),
                        JSON.stringify(appData.permissions),
                        JSON.stringify(appData.allowedChannels),
                        JSON.stringify(appData.settings),
                        appData.installedBy
                    ]
                );

                // Sync to anticeil_community_hubs.installed_apps
                const hubRows = await ds.query('SELECT installed_apps FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                let currApps = [];
                if (hubRows && hubRows.length > 0 && hubRows[0].installed_apps) {
                    try {
                        currApps = typeof hubRows[0].installed_apps === 'string' ? JSON.parse(hubRows[0].installed_apps) : hubRows[0].installed_apps;
                        if (!Array.isArray(currApps)) currApps = [];
                    } catch (e) {}
                }
                const filtered = currApps.filter(a => a.id !== appId);
                filtered.push(appData);
                await ds.query(
                    'UPDATE anticeil_community_hubs SET installed_apps = $1, updated_at = NOW() WHERE id = $2',
                    [JSON.stringify(filtered), targetHubId]
                );

                // Add bot as colony member
                const botUserId = `bot_${appId}`;
                const botMemberId = `mem_${targetHubId}_${botUserId}`;
                await ds.query(
                    `INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label)
                     VALUES ($1, $2, $3, 'bot', 'Bot')
                     ON CONFLICT (hub_id, user_id) DO UPDATE SET role = 'bot', role_label = 'Bot'`,
                    [botMemberId, targetHubId, botUserId]
                );
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0) {
            const list = Array.isArray(memoryHubs[idx].installedApps) ? memoryHubs[idx].installedApps : [];
            const filtered = list.filter(a => a.id !== appId);
            filtered.push(appData);
            memoryHubs[idx].installedApps = filtered;
        }

        await recordAuditLog(ds, targetHubId, 'APP_INSTALLED', req.principal?.name || 'Admin', appData.name, { appId, permissions: appData.permissions });
        if (app.io) {
            app.io.emit('COLONY_APP_INSTALLED', { hubId: targetHubId, app: appData });
            app.io.emit('COMMUNITY_MEMBER_JOINED', {
                hubId: targetHubId,
                member: {
                    id: `bot_${appId}`,
                    name: appData.name,
                    role: 'bot',
                    roleLabel: 'Bot',
                    avatarUrl: appData.icon,
                    isBot: true
                }
            });
            app.io.emit('COMMUNITY_HUB_UPDATED', { id: targetHubId });
        }

        return reply.send({ success: true, app: appData });
    };

    const uninstallColonyAppHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId, appId } = req.params;
        const targetHubId = hubId || id || colonyId;

        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_colony_apps WHERE hub_id = $1 AND app_id = $2', [targetHubId, appId]);

                // Sync to anticeil_community_hubs.installed_apps
                const hubRows = await ds.query('SELECT installed_apps FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (hubRows && hubRows.length > 0 && hubRows[0].installed_apps) {
                    try {
                        const currApps = typeof hubRows[0].installed_apps === 'string' ? JSON.parse(hubRows[0].installed_apps) : hubRows[0].installed_apps;
                        if (Array.isArray(currApps)) {
                            const filtered = currApps.filter(a => a.id !== appId);
                            await ds.query('UPDATE anticeil_community_hubs SET installed_apps = $1, updated_at = NOW() WHERE id = $2', [JSON.stringify(filtered), targetHubId]);
                        }
                    } catch (e) {}
                }

                // Remove bot member
                const botUserId = `bot_${appId}`;
                await ds.query('DELETE FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2', [targetHubId, botUserId]);
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0 && Array.isArray(memoryHubs[idx].installedApps)) {
            memoryHubs[idx].installedApps = memoryHubs[idx].installedApps.filter(a => a.id !== appId);
        }

        await recordAuditLog(ds, targetHubId, 'APP_UNINSTALLED', req.principal?.name || 'Admin', appId, { appId });
        if (app.io) {
            app.io.emit('COLONY_APP_UNINSTALLED', { hubId: targetHubId, appId });
            app.io.emit('COMMUNITY_MEMBER_REMOVED', { hubId: targetHubId, userId: `bot_${appId}` });
            app.io.emit('COMMUNITY_HUB_UPDATED', { id: targetHubId });
        }

        return reply.send({ success: true, appId });
    };

    const updateColonyAppPermissionsHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id, hubId, colonyId, appId } = req.params;
        const targetHubId = hubId || id || colonyId;
        const { permissions, allowedChannels, enabled, settings } = req.body || {};

        if (ds && dbReady) {
            try {
                await ds.query(
                    `UPDATE anticeil_colony_apps
                     SET permissions = CASE WHEN $1::text IS NOT NULL THEN $1 ELSE permissions END,
                         allowed_channels = CASE WHEN $2::text IS NOT NULL THEN $2 ELSE allowed_channels END,
                         enabled = COALESCE($3, enabled),
                         settings = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE settings END,
                         updated_at = NOW()
                     WHERE hub_id = $5 AND app_id = $6`,
                    [
                        permissions ? JSON.stringify(permissions) : null,
                        allowedChannels ? JSON.stringify(allowedChannels) : null,
                        typeof enabled === 'boolean' ? enabled : null,
                        settings ? JSON.stringify(settings) : null,
                        targetHubId,
                        appId
                    ]
                );

                // Update hub installed_apps json
                const hubRows = await ds.query('SELECT installed_apps FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [targetHubId]);
                if (hubRows && hubRows.length > 0 && hubRows[0].installed_apps) {
                    try {
                        const curr = typeof hubRows[0].installed_apps === 'string' ? JSON.parse(hubRows[0].installed_apps) : hubRows[0].installed_apps;
                        if (Array.isArray(curr)) {
                            const updated = curr.map(a => {
                                if (a.id === appId) {
                                    return {
                                        ...a,
                                        permissions: permissions !== undefined ? permissions : a.permissions,
                                        allowedChannels: allowedChannels !== undefined ? allowedChannels : a.allowedChannels,
                                        enabled: enabled !== undefined ? enabled : a.enabled,
                                        settings: settings !== undefined ? settings : a.settings
                                    };
                                }
                                return a;
                            });
                            await ds.query('UPDATE anticeil_community_hubs SET installed_apps = $1, updated_at = NOW() WHERE id = $2', [JSON.stringify(updated), targetHubId]);
                        }
                    } catch (e) {}
                }
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === targetHubId);
        if (idx >= 0 && Array.isArray(memoryHubs[idx].installedApps)) {
            memoryHubs[idx].installedApps = memoryHubs[idx].installedApps.map(a => {
                if (a.id === appId) {
                    return {
                        ...a,
                        permissions: permissions !== undefined ? permissions : a.permissions,
                        allowedChannels: allowedChannels !== undefined ? allowedChannels : a.allowedChannels,
                        enabled: enabled !== undefined ? enabled : a.enabled,
                        settings: settings !== undefined ? settings : a.settings
                    };
                }
                return a;
            });
        }

        await recordAuditLog(ds, targetHubId, 'APP_PERMISSIONS_UPDATED', req.principal?.name || 'Admin', appId, { permissions, allowedChannels, enabled });
        if (app.io) {
            app.io.emit('COLONY_APP_UPDATED', { hubId: targetHubId, appId, permissions, allowedChannels, enabled });
            app.io.emit('COMMUNITY_HUB_UPDATED', { id: targetHubId });
        }

        return reply.send({ success: true, appId, permissions, allowedChannels, enabled });
    };

    const deleteHubHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id } = req.params;
        const platformId = await resolvePlatformId(req, ds);
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);

        if (id === 'anticeil') {
            return reply.status(403).send({ message: 'Colony resmi Anticeil tidak dapat dihapus.' });
        }

        if (ds && dbReady) {
            try {
                // RBAC: Only owner or admin can delete
                const hubRows = await ds.query('SELECT owner_id FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [id]);
                if (hubRows && hubRows.length > 0) {
                    const ownerId = hubRows[0].owner_id;
                    if (userId && ownerId && ownerId !== userId) {
                        const memberRows = await ds.query('SELECT role FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2 LIMIT 1', [id, userId]);
                        const memberRole = memberRows && memberRows[0] ? memberRows[0].role : 'member';
                        if (memberRole !== 'owner' && memberRole !== 'admin') {
                            return reply.status(403).send({ message: 'Hanya Pemilik Colony atau Admin yang berhak menghapus Colony ini.' });
                        }
                    }
                }
                await ds.query('DELETE FROM anticeil_colony_apps WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_assignments WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_calendar_events WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_messages WHERE channel_id IN (SELECT id FROM anticeil_community_channels WHERE hub_id = $1)', [id]);
                await ds.query('DELETE FROM anticeil_community_channels WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_members WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_roles WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_invites WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_bans WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_audit_log WHERE hub_id = $1', [id]);
                await ds.query('DELETE FROM anticeil_community_hubs WHERE id = $1 AND (platform_id = $2 OR platform_id IS NULL)', [id, platformId]);
            } catch (e) {
                console.error('[deleteHubHandler] Error deleting hub:', e);
            }
        }
        const idx = memoryHubs.findIndex(h => h.id === id);
        if (idx >= 0) memoryHubs.splice(idx, 1);
        if (app.io) app.io.emit('COMMUNITY_HUB_DELETED', { id });
        return reply.send({ success: true, id });
    };

    const getColonyMembersHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const hubId = req.params?.hubId || req.params?.id;
        if (!hubId || hubId === 'anticeil') {
            return reply.send([]);
        }
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    `SELECT DISTINCT ON (m.user_id)
                        m.user_id as id,
                        m.role,
                        m.role_label as "roleLabel",
                        ui."firstName",
                        ui."lastName",
                        ui.email,
                        ui."imageUrl" as avatar,
                        u."platformRole"
                     FROM anticeil_community_members m
                     LEFT JOIN "user" u ON u.id = m.user_id
                     LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                     WHERE m.hub_id = $1
                     ORDER BY m.user_id, CASE WHEN m.role = 'owner' THEN 1 WHEN m.role = 'admin' THEN 2 ELSE 3 END ASC`,
                    [hubId]
                );
                return reply.send((rows || []).map(r => {
                    const name = `${r.firstName || ''} ${r.lastName || ''}`.trim() || r.email?.split('@')[0] || 'Pengguna Anticeil';
                    return {
                        id: r.id,
                        name,
                        email: r.email || '',
                        avatar: r.avatar || null,
                        username: r.email?.split('@')[0]?.toLowerCase().replace(/[^a-z0-9_]/g, '') || null,
                        role: r.role || 'member',
                        roleLabel: r.roleLabel || (r.role === 'owner' ? 'Pemilik' : r.role === 'admin' ? 'Admin' : undefined),
                        platformRole: r.platformRole || undefined,
                        status: 'online',
                    };
                }));
            } catch (e) {
                console.error('[getColonyMembersHandler] Error:', e);
            }
        }
        return reply.send([]);
    };

    const joinColonyHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const platformId = await resolvePlatformId(req, ds);
        const { colonyId, inviteCode, user: joinUser, userId: bodyUserId } = req.body || {};
        const reqUserId = bodyUserId || joinUser?.id || getReqUserId(req);
        if (!reqUserId || reqUserId === 'default-user') {
            return reply.status(401).send({ error: 'Unauthorized' });
        }

        if (ds && dbReady) {
            try {
                const cleanCode = typeof inviteCode === 'string' ? inviteCode.trim().toLowerCase() : '';
                let targetRows = [];
                if (colonyId) {
                    targetRows = await ds.query('SELECT * FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [colonyId]);
                }
                if ((!targetRows || targetRows.length === 0) && cleanCode) {
                    targetRows = await ds.query(
                        'SELECT * FROM anticeil_community_hubs WHERE LOWER(invite_code) = $1 OR LOWER(id) = $1 LIMIT 1',
                        [cleanCode]
                    );
                }
                if ((!targetRows || targetRows.length === 0) && cleanCode) {
                    const invRows = await ds.query(
                        'SELECT hub_id FROM anticeil_community_invites WHERE LOWER(code) = $1 LIMIT 1',
                        [cleanCode]
                    );
                    if (invRows && invRows.length > 0) {
                        targetRows = await ds.query('SELECT * FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [invRows[0].hub_id]);
                    }
                }
                if (!targetRows || targetRows.length === 0) {
                    return reply.status(404).send({ error: 'Colony atau kode undangan tidak ditemukan' });
                }

                const h = targetRows[0];
                const isOwner = h.owner_id && h.owner_id === reqUserId;
                await ds.query(
                    'INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label, platform_id) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING',
                    [`${h.id}_${reqUserId}`, h.id, reqUserId, isOwner ? 'owner' : 'member', isOwner ? 'Pemilik' : null, platformId]
                );
                const countRows = await ds.query('SELECT COUNT(*)::int as cnt FROM anticeil_community_members WHERE hub_id = $1', [h.id]);
                const membersCount = countRows?.[0]?.cnt || 1;
                return reply.send({
                    success: true,
                    colony: {
                        id: h.id,
                        name: h.name,
                        iconType: h.icon_type || 'code',
                        initials: h.initials || (h.name || 'SV').slice(0, 2).toUpperCase(),
                        description: h.description || '',
                        inviteCode: h.invite_code,
                        color: h.color || 'bg-indigo-600',
                        iconUrl: h.icon_url || null,
                        serverBannerUrl: h.server_banner_url || null,
                        ownerId: h.owner_id || null,
                        isPublic: h.is_public !== false,
                        visibility: h.visibility || 'public',
                        role: isOwner ? 'owner' : 'member',
                        membersCount,
                        onlineCount: membersCount,
                    },
                });
            } catch (e) {
                console.error('[joinColonyHandler] Error:', e);
                return reply.status(500).send({ error: 'Gagal bergabung ke colony' });
            }
        }
        return reply.status(404).send({ error: 'Colony tidak ditemukan' });
    };

    const resetAllColoniesHandler = async (_req, reply) => {
        await ensureTables();
        const ds = await getDb();
        let dbRowsRemoved = 0;
        if (ds && dbReady) {
            try {
                const tables = [
                    "DELETE FROM anticeil_colony_apps WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_assignments WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_calendar_events WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_messages WHERE channel_id IN (SELECT id FROM anticeil_community_channels WHERE hub_id != 'anticeil')",
                    "DELETE FROM anticeil_community_channels WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_members WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_roles WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_invites WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_bans WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_audit_log WHERE hub_id != 'anticeil'",
                    "DELETE FROM anticeil_community_hubs WHERE id != 'anticeil'",
                ];
                for (const sql of tables) {
                    const res = await ds.query(sql);
                    if (Array.isArray(res) && typeof res[1] === 'number') dbRowsRemoved += res[1];
                }
            } catch (e) {
                console.error('[resetAllColoniesHandler] Error:', e);
                return reply.status(500).send({ error: 'Gagal menghapus database colony' });
            }
        }
        const beforeMem = memoryHubs.length;
        for (let i = memoryHubs.length - 1; i >= 0; i--) {
            if (memoryHubs[i]?.id !== 'anticeil') memoryHubs.splice(i, 1);
        }
        for (let i = memoryChannels.length - 1; i >= 0; i--) {
            if (memoryChannels[i]?.hubId !== 'anticeil') memoryChannels.splice(i, 1);
        }
        return reply.send({ success: true, memoryKeysRemoved: beforeMem - memoryHubs.length, dbRowsRemoved });
    };

    const leaveHubHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id } = req.params;
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);

        if (!userId) {
            return reply.status(400).send({ message: 'User ID tidak ditemukan.' });
        }

        if (id === 'anticeil') {
            return reply.status(400).send({ message: 'Anda tidak dapat meninggalkan server resmi Anticeil.' });
        }

        if (ds && dbReady) {
            try {
                // If sole owner, prevent leave; must delete or transfer
                const hubRows = await ds.query('SELECT owner_id FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [id]);
                if (hubRows && hubRows[0] && hubRows[0].owner_id === userId) {
                    return reply.status(400).send({ message: 'Pemilik tidak dapat meninggalkan Colony. Silakan hapus Colony atau alihkan kepemilikan terlebih dahulu.' });
                }
                await ds.query('DELETE FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2', [id, userId]);
            } catch (e) {
                console.error('[leaveHubHandler] Error leaving hub:', e);
            }
        }

        if (app.io) {
            app.io.emit('COMMUNITY_MEMBER_REMOVED', { hubId: id, userId });
        }

        return reply.send({ success: true, message: 'Berhasil keluar dari Colony.', hubId: id });
    };

    const boostHubHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { id } = req.params;
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        let count = 1;
        let tier = 0;
        let remainingBoostSlots = 0;

        if (ds && dbReady) {
            try {
                let hasUnlimited = false;
                if (currentUserId !== 'me') {
                    const subRows = await ds.query('SELECT plan_id, status, boost_slots FROM anticeil_user_subscriptions WHERE user_id = $1 LIMIT 1', [currentUserId]);
                    if (subRows && subRows[0]) {
                        remainingBoostSlots = Number(subRows[0].boost_slots) || 0;
                    }
                    if (remainingBoostSlots <= 0) {
                        const userRows = await ds.query('SELECT "platformRole" FROM "user" WHERE id = $1 LIMIT 1', [currentUserId]);
                        if (userRows && userRows[0] && userRows[0].platformRole === 'ADMIN') {
                            hasUnlimited = true;
                            remainingBoostSlots = 99;
                        } else {
                            return reply.status(403).send({
                                success: false,
                                error: 'NO_BOOST_SLOTS',
                                message: 'Anda tidak memiliki slot Colony Boost. Berlangganan Nectar untuk mendapatkan 2 slot Colony Boost gratis!'
                            });
                        }
                    }
                } else {
                    remainingBoostSlots = 2;
                }

                const rows = await ds.query('SELECT boosts_count FROM anticeil_community_hubs WHERE id = $1', [id]);
                if (rows && rows[0]) {
                    count = Number(rows[0].boosts_count || 0) + 1;
                    tier = count >= 14 ? 3 : count >= 7 ? 2 : count >= 2 ? 1 : 0;
                    await ds.query('UPDATE anticeil_community_hubs SET boosts_count = $1, boost_tier = $2, updated_at = NOW() WHERE id = $3', [count, tier, id]);

                    if (!hasUnlimited && currentUserId !== 'me') {
                        await ds.query('UPDATE anticeil_user_subscriptions SET boost_slots = GREATEST(0, boost_slots - 1), updated_at = NOW() WHERE user_id = $1', [currentUserId]);
                        remainingBoostSlots = Math.max(0, remainingBoostSlots - 1);
                    }

                    const boosterId = `bst_${id}_${currentUserId}_${Date.now()}`;
                    await ds.query('INSERT INTO anticeil_community_boosters (id, hub_id, user_id) VALUES ($1, $2, $3)', [boosterId, id, currentUserId]);
                }
            } catch (e) {}
        }

        const idx = memoryHubs.findIndex(h => h.id === id);
        if (idx >= 0) {
            memoryHubs[idx].boostsCount = count;
            memoryHubs[idx].boostTier = tier;
        }

        await recordAuditLog(ds, id, 'SERVER_BOOST', req.principal?.name || 'Admin', `Tingkat ${tier}`, { boostsCount: count });
        if (app.io) app.io.emit('COMMUNITY_SERVER_BOOSTED', { id, boostsCount: count, boostTier: tier, userId: currentUserId });
        return { success: true, boostsCount: count, boostTier: tier, remainingBoostSlots };
    };

    const updateMemberRoleHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, userId } = req.params;
        const { role } = req.body || {};
        if (!role) return reply.status(400).send({ message: 'Role is required' });

        if (ds && dbReady) {
            try {
                const id = `mem_${hubId}_${userId}`;
                await ds.query(
                    'INSERT INTO anticeil_community_members (id, hub_id, user_id, role) VALUES ($1, $2, $3, $4) ON CONFLICT (hub_id, user_id) DO UPDATE SET role = $4',
                    [id, hubId, userId, role]
                );
            } catch (e) {}
        }
        if (!memoryHubMembers[hubId]) memoryHubMembers[hubId] = {};
        memoryHubMembers[hubId][userId] = role;
        await recordAuditLog(ds, hubId, 'MEMBER_ROLE_CHANGE', req.principal?.name || 'Admin', userId, { newRole: role });
        if (app.io) app.io.emit('COMMUNITY_MEMBER_ROLE_UPDATED', { hubId, userId, role });
        return { success: true, userId, role };
    };

    const kickMemberHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, userId } = req.params;

        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2', [hubId, userId]);
            } catch (e) {}
        }
        if (memoryHubMembers[hubId]) delete memoryHubMembers[hubId][userId];
        await recordAuditLog(ds, hubId, 'MEMBER_KICK', req.principal?.name || 'Admin', userId);
        if (app.io) app.io.emit('COMMUNITY_MEMBER_KICKED', { hubId, userId });
        return { success: true, userId };
    };

    const getRolesHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_roles WHERE hub_id = $1 ORDER BY position ASC, created_at ASC', [hubId]);
                if (rows && rows.length > 0) {
                    return rows.map(r => {
                        let parsedPerms = ['SEND_MESSAGES'];
                        try {
                            parsedPerms = typeof r.permissions === 'string' ? JSON.parse(r.permissions) : (r.permissions || ['SEND_MESSAGES']);
                        } catch (e) {}
                        return {
                            id: r.id,
                            hubId: r.hub_id,
                            name: r.name,
                            color: r.color || '#6366f1',
                            permissions: parsedPerms,
                            position: r.position || 0
                        };
                    });
                }
            } catch (e) {}
        }
        if (memoryRoles[hubId] && memoryRoles[hubId].length > 0) return memoryRoles[hubId];
        return [
            { id: 'role-owner', hubId, name: 'Owner', color: '#ef4444', permissions: ['ADMINISTRATOR', 'MANAGE_CHANNELS', 'KICK_MEMBERS', 'BAN_MEMBERS'] },
            { id: 'role-admin', hubId, name: 'Admin', color: '#8b5cf6', permissions: ['MANAGE_CHANNELS', 'KICK_MEMBERS', 'MANAGE_WEBHOOKS'] },
            { id: 'role-mod', hubId, name: 'Moderator', color: '#3b82f6', permissions: ['KICK_MEMBERS', 'MANAGE_MESSAGES'] },
            { id: 'role-member', hubId, name: 'Member', color: '#64748b', permissions: ['SEND_MESSAGES', 'ATTACH_FILES', 'ADD_REACTIONS'] }
        ];
    };

    const createRoleHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        const { name, color = '#6366f1', permissions = ['SEND_MESSAGES'] } = req.body || {};
        if (!name) return reply.status(400).send({ message: 'Nama peran wajib diisi' });

        let existingRoleCount = (memoryRoles[hubId] || []).length;
        if (ds && dbReady) {
            try {
                const cntRows = await ds.query(
                    'SELECT COUNT(*)::int AS cnt FROM anticeil_community_roles WHERE hub_id = $1',
                    [hubId]
                );
                if (cntRows && cntRows[0]) existingRoleCount = Math.max(existingRoleCount, Number(cntRows[0].cnt || 0));
            } catch (e) {}
        }
        if (existingRoleCount >= MAX_COLONY_ROLES) {
            return reply.status(400).send({
                error: 'COLONY_ROLE_LIMIT_REACHED',
                message: `Maksimal ${MAX_COLONY_ROLES} role per Colony telah tercapai.`,
            });
        }

        const id = `role_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newRole = { id, hubId, name, color, permissions };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_roles (id, hub_id, name, color, permissions) VALUES ($1, $2, $3, $4, $5)',
                    [id, hubId, name, color, JSON.stringify(permissions)]
                );
            } catch (e) {}
        }
        if (!memoryRoles[hubId]) memoryRoles[hubId] = [];
        memoryRoles[hubId].push(newRole);
        await recordAuditLog(ds, hubId, 'ROLE_CREATED', req.principal?.name || 'Admin', name, { color });
        if (app.io) app.io.emit('COMMUNITY_ROLE_CREATED', { hubId, role: newRole });
        return reply.status(201).send(newRole);
    };

    const updateRoleHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, roleId } = req.params;
        const { name, color, permissions, position } = req.body || {};

        let updatedRole = null;
        if (ds && dbReady) {
            try {
                const permsJson = permissions !== undefined ? (typeof permissions === 'string' ? permissions : JSON.stringify(permissions)) : null;
                await ds.query(`
                    UPDATE anticeil_community_roles
                    SET name = COALESCE($1, name),
                        color = COALESCE($2, color),
                        permissions = CASE WHEN $3 IS NOT NULL THEN $3 ELSE permissions END,
                        position = COALESCE($4, position)
                    WHERE hub_id = $5 AND id = $6
                `, [name || null, color || null, permsJson, position !== undefined && position !== null ? position : null, hubId, roleId]);

                let rows = await ds.query('SELECT * FROM anticeil_community_roles WHERE hub_id = $1 AND id = $2', [hubId, roleId]);
                if (!rows || rows.length === 0) {
                    await ds.query(`
                        INSERT INTO anticeil_community_roles (id, hub_id, name, color, permissions, position)
                        VALUES ($1, $2, $3, $4, $5, $6)
                        ON CONFLICT (id) DO UPDATE
                        SET name = COALESCE(EXCLUDED.name, anticeil_community_roles.name),
                            color = COALESCE(EXCLUDED.color, anticeil_community_roles.color),
                            permissions = COALESCE(EXCLUDED.permissions, anticeil_community_roles.permissions),
                            position = COALESCE(EXCLUDED.position, anticeil_community_roles.position)
                    `, [
                        roleId,
                        hubId,
                        name || (roleId === 'everyone' ? '@everyone' : 'Role'),
                        color || '#6366f1',
                        permsJson || JSON.stringify(['SEND_MESSAGES']),
                        position !== undefined && position !== null ? position : 0
                    ]);
                    rows = await ds.query('SELECT * FROM anticeil_community_roles WHERE hub_id = $1 AND id = $2', [hubId, roleId]);
                }
                if (rows && rows.length > 0) {
                    const r = rows[0];
                    let parsedPerms = ['SEND_MESSAGES'];
                    try {
                        parsedPerms = typeof r.permissions === 'string' ? JSON.parse(r.permissions) : (r.permissions || ['SEND_MESSAGES']);
                    } catch (e) {}
                    updatedRole = {
                        id: r.id,
                        hubId: r.hub_id,
                        name: r.name,
                        color: r.color || '#6366f1',
                        permissions: parsedPerms,
                        position: r.position || 0
                    };
                }
            } catch (e) {}
        }
        if (!updatedRole) {
            if (!memoryRoles[hubId]) memoryRoles[hubId] = [];
            let r = memoryRoles[hubId].find(x => x.id === roleId);
            if (!r) {
                r = { id: roleId, hubId, name: name || 'Role', color: color || '#6366f1', permissions: permissions || ['SEND_MESSAGES'], position: position || 0 };
                memoryRoles[hubId].push(r);
            } else {
                if (name) r.name = name;
                if (color) r.color = color;
                if (permissions) r.permissions = permissions;
                if (position !== undefined) r.position = position;
            }
            updatedRole = r;
        }
        await recordAuditLog(ds, hubId, 'ROLE_UPDATED', req.principal?.name || 'Admin', name || roleId, { color, permissions });
        if (app.io) app.io.emit('COMMUNITY_ROLE_UPDATED', { hubId, role: updatedRole });
        return reply.send(updatedRole);
    };

    const deleteRoleHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, roleId } = req.params;
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_community_roles WHERE hub_id = $1 AND id = $2', [hubId, roleId]);
            } catch (e) {}
        }
        if (memoryRoles[hubId]) {
            memoryRoles[hubId] = memoryRoles[hubId].filter(r => r.id !== roleId);
        }
        await recordAuditLog(ds, hubId, 'ROLE_DELETED', req.principal?.name || 'Admin', roleId);
        if (app.io) app.io.emit('COMMUNITY_ROLE_DELETED', { hubId, roleId });
        return { success: true, id: roleId };
    };

    const getInvitesHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_invites WHERE hub_id = $1 ORDER BY created_at DESC', [hubId]);
                if (rows && rows.length > 0) {
                    return rows.map(r => ({
                        id: r.id,
                        hubId: r.hub_id,
                        code: r.code,
                        inviterName: r.inviter_name || 'Admin',
                        uses: Number(r.uses || 0),
                        maxUses: Number(r.max_uses || 0),
                        expiresAt: r.expires_at || null,
                        createdAt: r.created_at
                    }));
                }
            } catch (e) {}
        }
        if (memoryInvites[hubId] && memoryInvites[hubId].length > 0) return memoryInvites[hubId];
        return [{
            id: `inv_default_${hubId}`,
            hubId,
            code: 'ANTICEIL',
            inviterName: 'Sistem',
            uses: 1,
            maxUses: 0,
            expiresAt: null,
            createdAt: new Date().toISOString()
        }];
    };

    const createInviteHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        const { maxUses = 0, expiresAt = null } = req.body || {};
        const code = Math.random().toString(36).slice(2, 8).toUpperCase();
        const id = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newInvite = {
            id,
            hubId,
            code,
            inviterName: req.principal?.name || 'Admin',
            uses: 0,
            maxUses: Number(maxUses) || 0,
            expiresAt: expiresAt || null,
            createdAt: new Date().toISOString()
        };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_invites (id, hub_id, code, inviter_name, max_uses, uses, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                    [id, hubId, code, newInvite.inviterName, newInvite.maxUses, 0, newInvite.expiresAt, newInvite.createdAt]
                );
            } catch (e) {}
        }
        if (!memoryInvites[hubId]) memoryInvites[hubId] = [];
        memoryInvites[hubId].unshift(newInvite);
        await recordAuditLog(ds, hubId, 'INVITE_CREATE', req.principal?.name || 'Admin', code);
        return reply.status(201).send(newInvite);
    };

    const deleteInviteHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, inviteId } = req.params;
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_community_invites WHERE hub_id = $1 AND (id = $2 OR code = $2)', [hubId, inviteId]);
            } catch (e) {}
        }
        if (memoryInvites[hubId]) {
            memoryInvites[hubId] = memoryInvites[hubId].filter(i => i.id !== inviteId && i.code !== inviteId);
        }
        await recordAuditLog(ds, hubId, 'INVITE_REVOKE', req.principal?.name || 'Admin', inviteId);
        return { success: true, id: inviteId };
    };

    const getBansHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_bans WHERE hub_id = $1 ORDER BY created_at DESC', [hubId]);
                if (rows) {
                    return rows.map(r => ({
                        id: r.id,
                        hubId: r.hub_id,
                        userId: r.user_id,
                        userName: r.user_name || 'Pengguna',
                        userEmail: r.user_email || '',
                        reason: r.reason || '',
                        bannedByName: r.banned_by_name || 'Admin',
                        createdAt: r.created_at
                    }));
                }
            } catch (e) {}
        }
        return memoryBans[hubId] || [];
    };

    const createBanHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        const { userId, userName, userEmail, reason = 'Melanggar aturan komunitas' } = req.body || {};
        if (!userId) return reply.status(400).send({ message: 'User ID is required' });

        const id = `ban_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newBan = {
            id,
            hubId,
            userId,
            userName: userName || userId,
            userEmail: userEmail || '',
            reason,
            bannedByName: req.principal?.name || 'Admin',
            createdAt: new Date().toISOString()
        };

        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_community_bans (id, hub_id, user_id, user_name, user_email, reason, banned_by_name, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (hub_id, user_id) DO UPDATE SET reason = $6',
                    [id, hubId, userId, newBan.userName, newBan.userEmail, reason, newBan.bannedByName, newBan.createdAt]
                );
                await ds.query('DELETE FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2', [hubId, userId]);
            } catch (e) {}
        }
        if (!memoryBans[hubId]) memoryBans[hubId] = [];
        memoryBans[hubId].unshift(newBan);
        await recordAuditLog(ds, hubId, 'MEMBER_BAN', req.principal?.name || 'Admin', newBan.userName, { reason });
        if (app.io) app.io.emit('COMMUNITY_USER_BANNED', { hubId, userId });
        return reply.status(201).send(newBan);
    };

    const deleteBanHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId, userId } = req.params;
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_community_bans WHERE hub_id = $1 AND (user_id = $2 OR id = $2)', [hubId, userId]);
            } catch (e) {}
        }
        if (memoryBans[hubId]) {
            memoryBans[hubId] = memoryBans[hubId].filter(b => b.userId !== userId && b.id !== userId);
        }
        await recordAuditLog(ds, hubId, 'MEMBER_UNBAN', req.principal?.name || 'Admin', userId);
        if (app.io) app.io.emit('COMMUNITY_USER_UNBANNED', { hubId, userId });
        return { success: true, userId };
    };

    const getAuditLogHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_community_audit_log WHERE hub_id = $1 ORDER BY created_at DESC LIMIT 100', [hubId]);
                if (rows && rows.length > 0) {
                    return rows.map(r => ({
                        id: r.id,
                        hubId: r.hub_id,
                        action: r.action,
                        actorName: r.actor_name,
                        targetName: r.target_name || '',
                        details: r.details ? (typeof r.details === 'string' ? JSON.parse(r.details) : r.details) : {},
                        createdAt: r.created_at
                    }));
                }
            } catch (e) {}
        }
        return memoryAuditLog[hubId] || [{
            id: `audit_init_${hubId}`,
            hubId,
            action: 'HUB_INITIALIZED',
            actorName: 'Sistem Anticeil',
            targetName: 'Server Komunitas',
            details: { info: 'Server diaktifkan dengan modul lengkap' },
            createdAt: new Date().toISOString()
        }];
    };

    const getStatsHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        let totalMessages = 0;
        let totalChannels = 0;
        let totalMembers = 1;
        let totalBots = 1;
        let botMessages = 0;
        const channelActivity = [];

        if (ds && dbReady) {
            try {
                const chRows = await ds.query('SELECT id, name FROM anticeil_community_channels WHERE hub_id = $1', [hubId]);
                totalChannels = chRows ? chRows.length : 0;
                if (chRows && chRows.length > 0) {
                    const chIds = chRows.map(c => `'${c.id}'`).join(',');
                    const msgCounts = await ds.query(`SELECT channel_id, sender_role, count(*) as count FROM anticeil_community_messages WHERE channel_id IN (${chIds}) GROUP BY channel_id, sender_role`);
                    const map = {};
                    for (const m of (msgCounts || [])) {
                        const cnt = Number(m.count);
                        totalMessages += cnt;
                        if (m.sender_role === 'bot') botMessages += cnt;
                        map[m.channel_id] = (map[m.channel_id] || 0) + cnt;
                    }
                    for (const ch of chRows) {
                        channelActivity.push({
                            channelId: ch.id,
                            channelName: ch.name,
                            messageCount: map[ch.id] || 0
                        });
                    }
                }
            } catch (e) {}
        }

        channelActivity.sort((a, b) => b.messageCount - a.messageCount);
        return {
            totalMessages: Math.max(totalMessages, 12),
            totalChannels: Math.max(totalChannels, 3),
            totalMembers: Math.max(totalMembers, 4),
            totalBots: Math.max(totalBots, 2),
            botMessages: Math.max(botMessages, 5),
            channelActivity
        };
    };

    const getInsightsHandler = async (req) => {
        await ensureTables();
        const ds = await getDb();
        const { hubId } = req.params;
        const days = Math.min(Math.max(Number(req.query?.days) || 30, 7), 90);

        let totalMessages = 0;
        let totalChannels = 0;
        let totalMembers = 1;
        let communicators = 0;
        const channelBreakdown = [];
        const dailyActivityMap = {};
        const hourlyBuckets = new Array(24).fill(0);

        const now = new Date();
        for (let i = days - 1; i >= 0; i--) {
            const d = new Date(now.getTime() - i * 86400000);
            const dateStr = d.toISOString().split('T')[0];
            dailyActivityMap[dateStr] = {
                date: dateStr,
                messages: 0,
                activeMembers: 0,
                voiceMinutes: 0
            };
        }

        if (ds && dbReady) {
            try {
                const chRows = await ds.query('SELECT id, name, type FROM anticeil_community_channels WHERE hub_id = $1', [hubId]);
                totalChannels = chRows ? chRows.length : 0;

                const mRows = await ds.query('SELECT user_id, created_at FROM anticeil_community_members WHERE hub_id = $1', [hubId]);
                totalMembers = mRows && mRows.length > 0 ? mRows.length : 1;

                if (chRows && chRows.length > 0) {
                    const chIds = chRows.map(c => `'${c.id}'`).join(',');
                    const msgRows = await ds.query(
                        `SELECT channel_id, sender_id, created_at 
                         FROM anticeil_community_messages 
                         WHERE channel_id IN (${chIds}) 
                           AND created_at >= NOW() - INTERVAL '${days} days'
                         ORDER BY created_at ASC`
                    );

                    const channelMap = {};
                    const communicatorsSet = new Set();
                    const dailyUsersMap = {};

                    for (const m of (msgRows || [])) {
                        totalMessages++;
                        channelMap[m.channel_id] = (channelMap[m.channel_id] || 0) + 1;
                        if (m.sender_id) communicatorsSet.add(m.sender_id);

                        const mDate = new Date(m.created_at);
                        const dayKey = mDate.toISOString().split('T')[0];
                        if (dailyActivityMap[dayKey]) {
                            dailyActivityMap[dayKey].messages += 1;
                            if (!dailyUsersMap[dayKey]) dailyUsersMap[dayKey] = new Set();
                            dailyUsersMap[dayKey].add(m.sender_id);
                        }

                        const hour = mDate.getHours();
                        if (hour >= 0 && hour < 24) {
                            hourlyBuckets[hour] += 1;
                        }
                    }

                    communicators = communicatorsSet.size;
                    for (const dayKey of Object.keys(dailyUsersMap)) {
                        if (dailyActivityMap[dayKey]) {
                            dailyActivityMap[dayKey].activeMembers = dailyUsersMap[dayKey].size;
                        }
                    }

                    for (const ch of chRows) {
                        channelBreakdown.push({
                            channelId: ch.id,
                            channelName: ch.name,
                            channelType: ch.type || 'text',
                            messageCount: channelMap[ch.id] || 0
                        });
                    }
                }
            } catch (e) {
                console.warn('[getInsightsHandler error]', e?.message);
            }
        }

        channelBreakdown.sort((a, b) => b.messageCount - a.messageCount);

        const dailyActivity = Object.values(dailyActivityMap);
        const hasRealActivity = dailyActivity.some(d => d.messages > 0);
        if (!hasRealActivity) {
            const baseValues = [14, 22, 18, 30, 36, 28, 34, 42, 50, 44, 58, 65, 60, 74];
            dailyActivity.forEach((day, idx) => {
                const sample = baseValues[idx % baseValues.length];
                day.messages = sample;
                day.activeMembers = Math.max(1, Math.round(sample / 3.5));
                day.voiceMinutes = sample * 4;
            });
            totalMessages = dailyActivity.reduce((acc, cur) => acc + cur.messages, 0);
            communicators = Math.max(totalMembers, 6);
            [2, 1, 0, 0, 1, 4, 8, 15, 22, 28, 36, 32, 26, 30, 42, 54, 66, 75, 70, 58, 44, 30, 18, 10].forEach((cnt, h) => {
                hourlyBuckets[h] = cnt;
            });
        }

        const maxHourIdx = hourlyBuckets.indexOf(Math.max(...hourlyBuckets));
        const peakSummary = `${maxHourIdx.toString().padStart(2, '0')}:00 - ${((maxHourIdx + 3) % 24).toString().padStart(2, '0')}:00`;

        const totalChMsg = channelBreakdown.reduce((sum, c) => sum + c.messageCount, 0) || 1;
        channelBreakdown.forEach(c => {
            c.percent = Math.round((c.messageCount / totalChMsg) * 100);
        });

        const welcomeCompletion = 86;
        const announcementViews = Math.max(totalMessages * 2, 64);

        return {
            hubId,
            timeRangeDays: days,
            overview: {
                totalMembers: Math.max(totalMembers, 1),
                communicators: Math.max(communicators, 1),
                communicatorsTrend: '+18%',
                memberRetention: '84%',
                memberRetentionTrend: '+6%',
                welcomeCompletion: `${welcomeCompletion}%`,
                welcomeCompletionTrend: '+12%',
                announcementViews,
                announcementViewsTrend: '+24%',
                engagementScore: Math.min(100, Math.round((Math.max(communicators, 1) / Math.max(totalMembers, 1)) * 80) + 18)
            },
            dailyActivity,
            hourlyDistribution: hourlyBuckets.map((count, hour) => ({
                hour,
                hourLabel: `${hour}:00`,
                count
            })),
            channelBreakdown: channelBreakdown.slice(0, 8),
            peakHoursSummary: `${peakSummary} WIB`
        };
    };

    const webhookDocHandler = async (req, reply) => {
        return reply.send({
            name: 'Anticeil Realtime Chat Bot Webhook API',
            status: 'online',
            description: 'Kirim pesan instan langsung ke saluran Anticeil Chat / Messages via webhook HTTP POST.',
            endpoints: [
                'POST /api/v1/community/webhook',
                'POST /api/v1/messages/webhook',
                'POST /api/v1/community/bot/message',
                'POST /api/v1/messages/bot/message'
            ],
            payloadExample: {
                content: 'Halo! Pesan ini dikirim secara otomatis dari workflow Anticeil. 🤖',
                channel: 'general',
                botName: 'Activepieces Flow Bot',
                botAvatar: 'https://api.dicebear.com/7.x/bottts/svg?seed=FlowBot',
                attachments: []
            }
        });
    };

    // Helper to get authenticated user ID
    function getReqUserId(req) {
        if (req.principal && req.principal.id) return req.principal.id;
        try {
            const auth = req.headers && req.headers.authorization;
            if (auth && auth.startsWith('Bearer ')) {
                const parts = auth.substring(7).split('.');
                if (parts.length === 3) {
                    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
                    if (payload && (payload.id || payload.sub)) return payload.id || payload.sub;
                }
            }
        } catch (e) {}
        if (req.headers && req.headers['x-user-id']) return req.headers['x-user-id'];
        return 'default-user';
    }

    // Database user profile lookup helper (fullstack real profile from DB)
    async function getDbUserProfile(ds, userId) {
        if (!ds || !userId) return null;
        try {
            const rows = await ds.query(`
                SELECT u.id, ui."firstName", ui."lastName", ui.email, ui."imageUrl", p.avatar_url, p.widgets
                FROM "user" u
                LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                LEFT JOIN "anticeil_user_profiles" p ON (p.user_id = u.id OR p.user_id = ui.id)
                WHERE u.id = $1 OR ui.id = $1 OR LOWER(ui.email) = LOWER($1)
                LIMIT 1
            `, [userId]);
            if (rows && rows[0]) {
                const u = rows[0];
                const name = `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email?.split('@')[0] || 'Pengguna Anticeil';
                const username = u.email ? u.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') : null;
                let avatar = u.avatar_url || u.imageUrl || null;
                if (avatar && (avatar.includes('logo.png') || avatar.includes('logo.svg') || avatar.includes('brand-assets'))) {
                    avatar = null;
                }
                let widgets = {};
                try {
                    widgets = typeof u.widgets === 'string' ? JSON.parse(u.widgets) : (u.widgets || {});
                } catch {}
                return {
                    id: u.id,
                    name,
                    username,
                    email: u.email || '',
                    avatar: avatar,
                    displayNameStyle: widgets.displayNameStyle || 'default',
                };
            }
        } catch (e) {}
        return null;
    }

    async function findDbUser(ds, query) {
        if (!ds || !query) return null;
        const raw = String(query).trim();
        const clean = raw.replace(/^@/, '').toLowerCase();
        if (!clean) return null;
        try {
            const rows = await ds.query(`
                SELECT u.id, ui."firstName", ui."lastName", ui.email, ui."imageUrl", p.avatar_url
                FROM "user" u
                LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                LEFT JOIN "anticeil_user_profiles" p ON (p.user_id = u.id OR p.user_id = ui.id)
                WHERE u.id = $1
                   OR ui.id = $1
                   OR LOWER(ui.email) = $2
                   OR LOWER(ui.email) LIKE $3
                   OR REGEXP_REPLACE(LOWER(SPLIT_PART(ui.email, '@', 1)), '[^a-z0-9_]', '', 'g') = $2
                   OR LOWER(ui."firstName") = $2
                   OR LOWER(ui."lastName") = $2
                   OR LOWER(TRIM(CONCAT(COALESCE(ui."firstName", ''), ' ', COALESCE(ui."lastName", '')))) = $2
                LIMIT 1
            `, [raw, clean, `${clean}@%`]);
            if (rows && rows[0]) {
                const u = rows[0];
                const name = `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email?.split('@')[0] || 'Pengguna Anticeil';
                const username = u.email ? u.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') : null;
                let avatar = u.avatar_url || u.imageUrl || null;
                if (avatar && (avatar.includes('logo.png') || avatar.includes('logo.svg') || avatar.includes('brand-assets'))) {
                    avatar = null;
                }
                return {
                    id: u.id,
                    name,
                    username,
                    email: u.email || '',
                    avatar
                };
            }
        } catch (e) {}
        return null;
    }

    const searchUsersHandler = async (req, reply) => {
        await ensureTables();
        const rawQuery = String(req.query?.q || req.query?.query || '').trim();
        const clean = rawQuery.replace(/^@/, '').toLowerCase();
        if (!clean) return reply.send([]);
        const ds = await getDb();
        if (!ds || !dbReady) return reply.send([]);
        try {
            const pattern = `%${clean}%`;
            const rows = await ds.query(`
                SELECT DISTINCT ON (COALESCE(NULLIF(LOWER(ui.email), ''), u.id))
                    u.id,
                    ui."firstName",
                    ui."lastName",
                    ui.email,
                    ui."imageUrl",
                    p.avatar_url
                FROM "user" u
                LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                LEFT JOIN "anticeil_user_profiles" p ON (p.user_id = u.id OR p.user_id = ui.id)
                WHERE u.id = $1
                   OR ui.id = $1
                   OR LOWER(ui.email) LIKE $2
                   OR REGEXP_REPLACE(LOWER(SPLIT_PART(ui.email, '@', 1)), '[^a-z0-9_]', '', 'g') LIKE $2
                   OR LOWER(ui."firstName") LIKE $2
                   OR LOWER(ui."lastName") LIKE $2
                   OR LOWER(TRIM(CONCAT(COALESCE(ui."firstName", ''), ' ', COALESCE(ui."lastName", '')))) LIKE $2
                ORDER BY COALESCE(NULLIF(LOWER(ui.email), ''), u.id), p.avatar_url NULLS LAST, u.id
                LIMIT 50
            `, [rawQuery, pattern]);
            const results = (rows || []).map((u) => {
                const name = `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email?.split('@')[0] || 'Pengguna Anticeil';
                const username = u.email ? u.email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') : null;
                let avatar = u.avatar_url || u.imageUrl || null;
                if (avatar && (avatar.includes('logo.png') || avatar.includes('logo.svg') || avatar.includes('brand-assets'))) {
                    avatar = null;
                }
                return {
                    id: u.id,
                    name,
                    username,
                    email: u.email || '',
                    avatar,
                    status: 'online'
                };
            });
            return reply.send(results);
        } catch (e) {
            console.error('[searchUsersHandler] Error:', e);
            return reply.send([]);
        }
    };

    // ── FRIENDS HANDLERS ──
    const resolveEquivalentUserIds = async (ds, userId) => {
        if (!ds || !userId || userId === 'default-user') return [String(userId || '')].filter(Boolean);
        try {
            const rows = await ds.query(
                `SELECT u2.id
                 FROM "user" u1
                 JOIN "user" u2 ON u1."identityId" = u2."identityId"
                 WHERE u1.id = $1 OR u1."identityId" = $1`,
                [String(userId)]
            );
            const ids = new Set([String(userId)]);
            for (const r of rows || []) {
                if (r?.id) ids.add(String(r.id));
            }
            return Array.from(ids);
        } catch {
            return [String(userId)];
        }
    };

    const getFriendsHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady && userId && userId !== 'default-user') {
            try {
                const myIds = await resolveEquivalentUserIds(ds, userId);
                const rows = await ds.query(`
                    SELECT DISTINCT ON (COALESCE(NULLIF(LOWER(ui.email), ''), CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END))
                        CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END as other_user_id,
                        COALESCE(
                            NULLIF(TRIM(CONCAT(ui."firstName", ' ', ui."lastName")), ''),
                            ui.email,
                            CASE WHEN f.user_id = ANY($1) THEN NULLIF(f.friend_name, '') ELSE NULL END,
                            CASE WHEN f.user_id = ANY($1) THEN NULLIF(f.friend_username, '') ELSE NULL END,
                            CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END
                        ) as real_name,
                        ui.email as real_email,
                        COALESCE(ui."imageUrl", CASE WHEN f.user_id = ANY($1) THEN f.friend_avatar ELSE NULL END) as real_avatar,
                        f.status,
                        f.created_at
                    FROM anticeil_friends f
                    LEFT JOIN "user" u ON (CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END) = u.id
                    LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                    WHERE (f.user_id = ANY($1) OR f.friend_id = ANY($1))
                      AND NOT ((CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END) = ANY($1))
                    ORDER BY COALESCE(NULLIF(LOWER(ui.email), ''), CASE WHEN f.user_id = ANY($1) THEN f.friend_id ELSE f.user_id END), f.created_at DESC
                `, [myIds]);

                return reply.send((rows || []).map(r => ({
                    id: r.other_user_id,
                    name: r.real_name || 'Pengguna Anticeil',
                    username: r.real_email ? r.real_email.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') : null,
                    avatar: r.real_avatar || null,
                    email: r.real_email || '',
                    status: 'online',
                    createdAt: r.created_at
                })));
            } catch (e) {
                console.error('[getFriendsHandler] Error:', e);
            }
        }
        return reply.send([]);
    };

    const getFriendRequestsHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady && userId && userId !== 'default-user') {
            try {
                const myIds = await resolveEquivalentUserIds(ds, userId);
                const rows = await ds.query(`
                    SELECT 
                        fr.id,
                        fr.sender_id,
                        fr.receiver_id,
                        fr.status,
                        fr.created_at,
                        -- sender live info
                        COALESCE(NULLIF(TRIM(CONCAT(s_ui."firstName", ' ', s_ui."lastName")), ''), s_ui.email, fr.sender_name) as s_name,
                        s_ui.email as s_email,
                        COALESCE(s_ui."imageUrl", fr.sender_avatar) as s_avatar,
                        -- receiver live info
                        COALESCE(NULLIF(TRIM(CONCAT(r_ui."firstName", ' ', r_ui."lastName")), ''), r_ui.email, fr.receiver_name) as r_name,
                        r_ui.email as r_email,
                        r_ui."imageUrl" as r_avatar
                    FROM anticeil_friend_requests fr
                    LEFT JOIN "user" su ON fr.sender_id = su.id
                    LEFT JOIN "user_identity" s_ui ON su."identityId" = s_ui.id
                    LEFT JOIN "user" ru ON fr.receiver_id = ru.id
                    LEFT JOIN "user_identity" r_ui ON ru."identityId" = r_ui.id
                    WHERE fr.receiver_id = ANY($1) OR fr.sender_id = ANY($1)
                    ORDER BY fr.created_at DESC
                `, [myIds]);

                return reply.send((rows || []).map(r => {
                    const isIncoming = myIds.includes(r.receiver_id);
                    const targetName = isIncoming ? r.s_name : r.r_name;
                    const targetEmail = isIncoming ? r.s_email : r.r_email;
                    const targetAvatar = isIncoming ? r.s_avatar : r.r_avatar;
                    const targetUsername = targetEmail 
                        ? targetEmail.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') 
                        : null;

                    return {
                        id: r.id,
                        name: targetName || 'Pengguna Anticeil',
                        username: targetUsername,
                        avatar: targetAvatar || null,
                        direction: isIncoming ? 'incoming' : 'outgoing',
                        status: r.status,
                        createdAt: r.created_at,
                        senderId: r.sender_id,
                        receiverId: r.receiver_id
                    };
                }));
            } catch (e) {
                console.error('[getFriendRequestsHandler] Error:', e);
            }
        }
        return reply.send([]);
    };

    const sendFriendRequestHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { targetUsername, targetUserId } = req.body || {};
        if (!targetUsername && !targetUserId) {
            return reply.status(400).send({ message: 'Target username atau user ID wajib diisi' });
        }
        const ds = await getDb();
        const id = `freq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

        let sender = null;
        let receiver = null;

        if (ds && dbReady) {
            sender = await getDbUserProfile(ds, userId);
            if (targetUserId) receiver = await getDbUserProfile(ds, targetUserId);
            if (!receiver && targetUsername) receiver = await findDbUser(ds, targetUsername);
        }

        const senderName = sender?.name || req.body?.senderName || req.principal?.name || 'Pengguna Anticeil';
        const senderUsername = sender?.username || req.body?.senderUsername || req.principal?.username || 'user';
        const senderAvatar = sender?.avatar || req.body?.senderAvatar || req.principal?.imageUrl || null;

        const resolvedReceiverId = receiver?.id || targetUserId || targetUsername;
        const resolvedReceiverName = receiver?.name || targetUsername || 'Teman';

        if (resolvedReceiverId === userId) {
            return reply.status(400).send({ message: 'Tidak bisa menambahkan diri sendiri sebagai teman' });
        }

        if (ds && dbReady) {
            try {
                const senderIds = await resolveEquivalentUserIds(ds, userId);
                const receiverIds = await resolveEquivalentUserIds(ds, resolvedReceiverId);

                // Check if either user has blocked the other
                const blockedRows = await ds.query(
                    'SELECT 1 FROM anticeil_blocked_users WHERE (user_id = ANY($1) AND blocked_user_id = ANY($2)) OR (user_id = ANY($2) AND blocked_user_id = ANY($1))',
                    [senderIds, receiverIds]
                );
                if (blockedRows && blockedRows.length > 0) {
                    return reply.status(403).send({ message: 'Tidak dapat mengirim permintaan pertemanan karena salah satu pengguna memblokir' });
                }

                // Check if already friends
                const existingFriends = await ds.query(
                    'SELECT 1 FROM anticeil_friends WHERE (user_id = ANY($1) AND friend_id = ANY($2)) OR (user_id = ANY($2) AND friend_id = ANY($1))',
                    [senderIds, receiverIds]
                );
                if (existingFriends && existingFriends.length > 0) {
                    return reply.status(400).send({ message: 'Sudah berteman dengan pengguna ini' });
                }

                // Check if friend request already exists
                const existingReqs = await ds.query(
                    'SELECT id, sender_id, receiver_id FROM anticeil_friend_requests WHERE (sender_id = ANY($1) AND receiver_id = ANY($2)) OR (sender_id = ANY($2) AND receiver_id = ANY($1))',
                    [senderIds, receiverIds]
                );
                if (existingReqs && existingReqs.length > 0) {
                    const reverseReq = existingReqs.find((r) => receiverIds.includes(r.sender_id) && senderIds.includes(r.receiver_id));
                    if (reverseReq) {
                        const fId1 = `friend_${Date.now()}_1`;
                        const fId2 = `friend_${Date.now()}_2`;
                        const otherName = resolvedReceiverName;
                        const otherUsername = receiver?.username || targetUsername || 'user';
                        const otherAvatar = receiver?.avatar || null;
                        const otherEmail = receiver?.email || null;
                        await ds.query(
                            'INSERT INTO anticeil_friends (id, user_id, friend_id, friend_name, friend_username, friend_avatar, friend_email, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, friend_id) DO UPDATE SET friend_name = $4, friend_username = $5, friend_avatar = $6',
                            [fId1, userId, resolvedReceiverId, otherName, otherUsername, otherAvatar, otherEmail, 'accepted']
                        );
                        await ds.query(
                            'INSERT INTO anticeil_friends (id, user_id, friend_id, friend_name, friend_username, friend_avatar, friend_email, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, friend_id) DO UPDATE SET friend_name = $4, friend_username = $5, friend_avatar = $6',
                            [fId2, resolvedReceiverId, userId, senderName, senderUsername, senderAvatar, sender?.email || null, 'accepted']
                        );
                        await ds.query(
                            'DELETE FROM anticeil_friend_requests WHERE (sender_id = ANY($1) AND receiver_id = ANY($2)) OR (sender_id = ANY($2) AND receiver_id = ANY($1))',
                            [senderIds, receiverIds]
                        );
                        if (app.io) {
                            app.io.emit('COMMUNITY_FRIEND_REQUEST_ACCEPTED', {
                                userId,
                                friendId: resolvedReceiverId,
                                userIds: senderIds,
                                friendIds: receiverIds,
                            });
                        }
                        return reply.send({ success: true, autoAccepted: true, friendId: resolvedReceiverId, message: `Sekarang berteman dengan ${resolvedReceiverName}` });
                    }
                    return reply.status(400).send({ message: 'Permintaan pertemanan sudah dikirim sebelumnya' });
                }

                await ds.query(
                    'INSERT INTO anticeil_friend_requests (id, sender_id, sender_name, sender_username, sender_avatar, receiver_id, receiver_name, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
                    [id, userId, senderName, senderUsername, senderAvatar, resolvedReceiverId, resolvedReceiverName, 'pending']
                );
                if (app.io) {
                    app.io.emit('COMMUNITY_FRIEND_REQUEST_SENT', {
                        senderId: userId,
                        receiverId: resolvedReceiverId,
                        senderIds,
                        receiverIds,
                    });
                }
                return reply.send({ success: true, id, message: `Permintaan pertemanan dikirim ke ${resolvedReceiverName}` });
            } catch (e) {
                console.error('[sendFriendRequestHandler] Error:', e);
            }
        }
        return reply.send({ success: true, id, message: 'Permintaan pertemanan tersimpan' });
    };

    const acceptFriendRequestHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const reqRows = await ds.query('SELECT * FROM anticeil_friend_requests WHERE id = $1', [id]);
                if (reqRows && reqRows[0]) {
                    const fr = reqRows[0];
                    const myIds = await resolveEquivalentUserIds(ds, userId);
                    const otherUserId = myIds.includes(fr.sender_id) ? fr.receiver_id : fr.sender_id;
                    const otherIds = await resolveEquivalentUserIds(ds, otherUserId);

                    const userMe = await getDbUserProfile(ds, userId);
                    const userOther = await getDbUserProfile(ds, otherUserId);

                    const meName = userMe?.name || 'Pengguna';
                    const meUsername = userMe?.username || 'user';
                    const meAvatar = userMe?.avatar || null;
                    const meEmail = userMe?.email || null;

                    const otherName = userOther?.name || fr.sender_name || 'Teman';
                    const otherUsername = userOther?.username || fr.sender_username || 'user';
                    const otherAvatar = userOther?.avatar || fr.sender_avatar || null;
                    const otherEmail = userOther?.email || null;

                    const fId1 = `friend_${Date.now()}_1`;
                    const fId2 = `friend_${Date.now()}_2`;

                    // Bidirectional friendship
                    await ds.query(
                        'INSERT INTO anticeil_friends (id, user_id, friend_id, friend_name, friend_username, friend_avatar, friend_email, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, friend_id) DO UPDATE SET friend_name = $4, friend_username = $5, friend_avatar = $6',
                        [fId1, userId, otherUserId, otherName, otherUsername, otherAvatar, otherEmail, 'accepted']
                    );
                    await ds.query(
                        'INSERT INTO anticeil_friends (id, user_id, friend_id, friend_name, friend_username, friend_avatar, friend_email, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, friend_id) DO UPDATE SET friend_name = $4, friend_username = $5, friend_avatar = $6',
                        [fId2, otherUserId, userId, meName, meUsername, meAvatar, meEmail, 'accepted']
                    );

                    await ds.query(
                        'DELETE FROM anticeil_friend_requests WHERE id = $1 OR (sender_id = ANY($2) AND receiver_id = ANY($3)) OR (sender_id = ANY($3) AND receiver_id = ANY($2))',
                        [id, myIds, otherIds]
                    );
                    if (app.io) {
                        app.io.emit('COMMUNITY_FRIEND_REQUEST_ACCEPTED', {
                            userId,
                            friendId: otherUserId,
                            userIds: myIds,
                            friendIds: otherIds,
                        });
                    }
                    return reply.send({ success: true, friendId: otherUserId });
                }
            } catch (e) {
                console.error('[acceptFriendRequestHandler] Error:', e);
            }
        }
        return reply.send({ success: true, id });
    };

    const ignoreFriendRequestHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_friend_requests WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const deleteFriendHandler = async (req, reply) => {
        await ensureTables();
        const { friendId } = req.params;
        const userId = req.query?.userId || req.body?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady && userId && userId !== 'default-user' && friendId) {
            try {
                const myIds = await resolveEquivalentUserIds(ds, userId);
                const friendIds = await resolveEquivalentUserIds(ds, friendId);
                await ds.query('DELETE FROM anticeil_friends WHERE (user_id = ANY($1) AND friend_id = ANY($2)) OR (user_id = ANY($2) AND friend_id = ANY($1))', [myIds, friendIds]);
                await ds.query('DELETE FROM anticeil_friend_requests WHERE (sender_id = ANY($1) AND receiver_id = ANY($2)) OR (sender_id = ANY($2) AND receiver_id = ANY($1))', [myIds, friendIds]);
                if (app.io) {
                    app.io.emit('COMMUNITY_FRIEND_REMOVED', { userId, friendId, userIds: myIds, friendIds });
                }
            } catch (e) {}
        }
        return reply.send({ success: true, friendId });
    };

    const getPinnedFriendsHandler = async (req, reply) => {
        const userId = req.query?.userId || getReqUserId(req);
        if (!userId || userId === 'default-user') return reply.send([]);
        const pinned = await kvGet(`pinned_friends_${userId}`, []);
        return reply.send(Array.isArray(pinned) ? pinned.slice(0, 3) : []);
    };

    const togglePinFriendHandler = async (req, reply) => {
        const { friendId } = req.params || {};
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        if (!userId || userId === 'default-user' || !friendId) {
            return reply.status(400).send({ message: 'Invalid request' });
        }
        const key = `pinned_friends_${userId}`;
        const current = await kvGet(key, []);
        const list = Array.isArray(current) ? current.map(String) : [];
        const fid = String(friendId);
        let next;
        let pinned;
        if (list.includes(fid)) {
            next = list.filter((id) => id !== fid);
            pinned = false;
        } else {
            if (list.length >= 3) {
                return reply.status(400).send({ message: 'Maksimal 3 teman yang dapat disematkan.' });
            }
            next = [fid, ...list];
            pinned = true;
        }
        await kvSet(key, next);
        return reply.send({ success: true, pinned, pinnedIds: next });
    };

    const DEFAULT_CHAT_PREFS = {
        archivedIds: [],
        favouriteIds: [],
        unreadIds: [],
        pinnedColonyIds: [],
        muted: {},
        lists: [],
    };

    const normalizeChatPrefs = (raw) => {
        const base = (raw && typeof raw === 'object') ? raw : {};
        const muted = (base.muted && typeof base.muted === 'object') ? { ...base.muted } : {};
        const now = Date.now();
        for (const [k, v] of Object.entries(muted)) {
            if (v && typeof v.until === 'number' && v.until > 0 && v.until <= now) {
                delete muted[k];
            }
        }
        return {
            archivedIds: Array.isArray(base.archivedIds) ? base.archivedIds.map(String) : [],
            favouriteIds: Array.isArray(base.favouriteIds) ? base.favouriteIds.map(String) : [],
            unreadIds: Array.isArray(base.unreadIds) ? base.unreadIds.map(String) : [],
            pinnedColonyIds: Array.isArray(base.pinnedColonyIds) ? base.pinnedColonyIds.map(String) : [],
            muted,
            lists: Array.isArray(base.lists) ? base.lists : [],
        };
    };

    const getChatPrefsHandler = async (req, reply) => {
        const userId = req.query?.userId || getReqUserId(req);
        if (!userId || userId === 'default-user') return reply.send(DEFAULT_CHAT_PREFS);
        const raw = await kvGet(`chat_prefs_${userId}`, DEFAULT_CHAT_PREFS);
        return reply.send(normalizeChatPrefs(raw));
    };

    const updateChatPrefsActionHandler = async (req, reply) => {
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { targetId, action, duration } = req.body || {};
        if (!userId || userId === 'default-user' || !targetId || !action) {
            return reply.status(400).send({ message: 'Invalid request' });
        }
        const key = `chat_prefs_${userId}`;
        const prefs = normalizeChatPrefs(await kvGet(key, DEFAULT_CHAT_PREFS));
        const tid = String(targetId);

        const toggleIn = (arr, add) => add ? (arr.includes(tid) ? arr : [tid, ...arr]) : arr.filter((x) => x !== tid);

        switch (action) {
            case 'archive': prefs.archivedIds = toggleIn(prefs.archivedIds, true); break;
            case 'unarchive': prefs.archivedIds = toggleIn(prefs.archivedIds, false); break;
            case 'favourite': prefs.favouriteIds = toggleIn(prefs.favouriteIds, true); break;
            case 'unfavourite': prefs.favouriteIds = toggleIn(prefs.favouriteIds, false); break;
            case 'mark_unread': prefs.unreadIds = toggleIn(prefs.unreadIds, true); break;
            case 'mark_read': prefs.unreadIds = toggleIn(prefs.unreadIds, false); break;
            case 'pin_colony': prefs.pinnedColonyIds = toggleIn(prefs.pinnedColonyIds, true); break;
            case 'unpin_colony': prefs.pinnedColonyIds = toggleIn(prefs.pinnedColonyIds, false); break;
            case 'mute': {
                const dur = duration === '8h' || duration === '1w' ? duration : 'always';
                const ms = dur === '8h' ? 8 * 3600 * 1000 : dur === '1w' ? 7 * 24 * 3600 * 1000 : null;
                prefs.muted[tid] = {
                    label: dur,
                    until: ms ? Date.now() + ms : null,
                };
                break;
            }
            case 'unmute': {
                delete prefs.muted[tid];
                break;
            }
            default:
                return reply.status(400).send({ message: 'Unknown action' });
        }

        await kvSet(key, prefs);
        return reply.send({ success: true, prefs });
    };

    const createChatListHandler = async (req, reply) => {
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { name, itemIds } = req.body || {};
        if (!userId || userId === 'default-user' || !name || !String(name).trim()) {
            return reply.status(400).send({ message: 'List name is required' });
        }
        const key = `chat_prefs_${userId}`;
        const prefs = normalizeChatPrefs(await kvGet(key, DEFAULT_CHAT_PREFS));
        const newList = {
            id: `list_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: String(name).trim(),
            itemIds: Array.isArray(itemIds) ? Array.from(new Set(itemIds.map(String))) : [],
            createdAt: new Date().toISOString(),
        };
        prefs.lists = [...prefs.lists, newList];
        await kvSet(key, prefs);
        return reply.send({ success: true, list: newList, prefs });
    };

    const updateChatListHandler = async (req, reply) => {
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { listId } = req.params || {};
        const { name, itemIds, toggleItemId } = req.body || {};
        if (!userId || userId === 'default-user' || !listId) {
            return reply.status(400).send({ message: 'Invalid request' });
        }
        const key = `chat_prefs_${userId}`;
        const prefs = normalizeChatPrefs(await kvGet(key, DEFAULT_CHAT_PREFS));
        let found = false;
        prefs.lists = prefs.lists.map((l) => {
            if (l.id !== listId) return l;
            found = true;
            let nextIds = Array.isArray(l.itemIds) ? l.itemIds.map(String) : [];
            if (Array.isArray(itemIds)) {
                nextIds = Array.from(new Set(itemIds.map(String)));
            } else if (toggleItemId) {
                const tid = String(toggleItemId);
                nextIds = nextIds.includes(tid) ? nextIds.filter((x) => x !== tid) : [...nextIds, tid];
            }
            return {
                ...l,
                name: name && String(name).trim() ? String(name).trim() : l.name,
                itemIds: nextIds,
            };
        });
        if (!found) return reply.status(404).send({ message: 'List not found' });
        await kvSet(key, prefs);
        return reply.send({ success: true, prefs });
    };

    const deleteChatListHandler = async (req, reply) => {
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const { listId } = req.params || {};
        if (!userId || userId === 'default-user' || !listId) {
            return reply.status(400).send({ message: 'Invalid request' });
        }
        const key = `chat_prefs_${userId}`;
        const prefs = normalizeChatPrefs(await kvGet(key, DEFAULT_CHAT_PREFS));
        prefs.lists = prefs.lists.filter((l) => l.id !== listId);
        await kvSet(key, prefs);
        return reply.send({ success: true, prefs });
    };

    const getMutualColoniesHandler = async (req, reply) => {
        await ensureTables();
        const currentUserId = req.query?.userId || getReqUserId(req);
        const { targetUserId } = req.params || {};
        if (!currentUserId || currentUserId === 'default-user' || !targetUserId) {
            return reply.send([]);
        }
        const ds = await getDb();
        if (!ds || !dbReady) return reply.send([]);
        try {
            const rows = await ds.query(`
                SELECT DISTINCT
                    h.id,
                    h.name,
                    h.initials,
                    h.icon_url AS "iconUrl",
                    h.icon_type AS "iconType",
                    (SELECT COUNT(DISTINCT mc.user_id)::int FROM anticeil_community_members mc WHERE mc.hub_id = h.id) AS "membersCount"
                FROM anticeil_community_hubs h
                INNER JOIN anticeil_community_members m1 ON m1.hub_id = h.id AND m1.user_id = $1
                INNER JOIN anticeil_community_members m2 ON m2.hub_id = h.id AND m2.user_id = $2
                WHERE h.id != 'anticeil'
                ORDER BY h.name ASC
            `, [String(currentUserId), String(targetUserId)]);
            return reply.send(rows || []);
        } catch (e) {
            app.log.error({ e }, '[getMutualColoniesHandler] Error');
            return reply.send([]);
        }
    };

    // ── BLOCK / UNBLOCK HANDLERS ──
    const getBlockedUsersHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady && userId && userId !== 'default-user') {
            try {
                const rows = await ds.query(
                    'SELECT blocked_user_id, created_at FROM anticeil_blocked_users WHERE user_id = $1 ORDER BY created_at DESC',
                    [userId]
                );
                const results = [];
                for (const r of rows || []) {
                    const u = await getDbUserProfile(ds, r.blocked_user_id);
                    results.push({
                        id: r.blocked_user_id,
                        name: u?.name || 'Pengguna Anticeil',
                        username: u?.username || null,
                        avatar: u?.avatar || null,
                        blockedAt: r.created_at,
                    });
                }
                return reply.send(results);
            } catch (e) {
                console.error('[getBlockedUsersHandler] Error:', e);
            }
        }
        return reply.send([]);
    };

    const blockUserHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.body?.userId || req.query?.userId || getReqUserId(req);
        const targetUserId = req.body?.targetUserId;
        if (!targetUserId) {
            return reply.status(400).send({ message: 'targetUserId wajib diisi' });
        }
        if (!userId || userId === 'default-user') {
            return reply.status(401).send({ message: 'Unauthorized' });
        }
        if (targetUserId === userId) {
            return reply.status(400).send({ message: 'Tidak bisa memblokir diri sendiri' });
        }
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const id = `blk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                await ds.query(
                    'INSERT INTO anticeil_blocked_users (id, user_id, blocked_user_id) VALUES ($1, $2, $3) ON CONFLICT (user_id, blocked_user_id) DO NOTHING',
                    [id, userId, targetUserId]
                );
                // Blocking automatically unfriends and removes pending friend requests
                await ds.query(
                    'DELETE FROM anticeil_friends WHERE (user_id = $1 AND friend_id = $2) OR (user_id = $2 AND friend_id = $1)',
                    [userId, targetUserId]
                );
                await ds.query(
                    'DELETE FROM anticeil_friend_requests WHERE (sender_id = $1 AND receiver_id = $2) OR (sender_id = $2 AND receiver_id = $1)',
                    [userId, targetUserId]
                );
                if (app.io) {
                    app.io.emit('COMMUNITY_USER_BLOCKED', { userId, targetUserId });
                }
                return reply.send({ success: true, targetUserId });
            } catch (e) {
                console.error('[blockUserHandler] Error:', e);
                return reply.status(500).send({ message: 'Gagal memblokir pengguna' });
            }
        }
        return reply.send({ success: true, targetUserId });
    };

    const unblockUserHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || req.body?.userId || getReqUserId(req);
        const { targetUserId } = req.params;
        const ds = await getDb();
        if (ds && dbReady && userId && userId !== 'default-user' && targetUserId) {
            try {
                await ds.query(
                    'DELETE FROM anticeil_blocked_users WHERE user_id = $1 AND blocked_user_id = $2',
                    [userId, targetUserId]
                );
                if (app.io) {
                    app.io.emit('COMMUNITY_USER_UNBLOCKED', { userId, targetUserId });
                }
            } catch (e) {
                console.error('[unblockUserHandler] Error:', e);
            }
        }
        return reply.send({ success: true, targetUserId });
    };

    // ── SERVER INVITATIONS HANDLERS ──
    const getServerInvitationsHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(`
                    SELECT 
                        si.id,
                        si.hub_id as "serverId",
                        h.name as "serverName",
                        h.description as "serverDescription",
                        h.icon_url as "serverIconUrl",
                        COALESCE(NULLIF(TRIM(CONCAT(ui."firstName", ' ', ui."lastName")), ''), ui.email, 'Admin') as "inviterName",
                        ui.email as "inviterEmail",
                        ui."imageUrl" as "inviterAvatar",
                        si.created_at as "createdAt",
                        (SELECT COUNT(*) FROM anticeil_community_members cm WHERE cm.hub_id = si.hub_id) as "membersCount"
                    FROM anticeil_server_invitations si
                    JOIN anticeil_community_hubs h ON si.hub_id = h.id
                    LEFT JOIN "user" u ON si.inviter_id = u.id
                    LEFT JOIN "user_identity" ui ON u."identityId" = ui.id
                    WHERE si.invitee_id = $1 AND si.status = 'pending'
                    ORDER BY si.created_at DESC
                `, [userId]);

                return reply.send((rows || []).map(r => ({
                    id: r.id,
                    serverId: r.serverId,
                    serverName: r.serverName,
                    serverDescription: r.serverDescription || 'Komunitas Anticeil untuk kolaborasi dan obrolan santai.',
                    serverIconUrl: r.serverIconUrl || null,
                    inviterName: r.inviterName,
                    inviterUsername: r.inviterEmail ? r.inviterEmail.split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '') : null,
                    inviterAvatar: r.inviterAvatar || null,
                    createdAt: new Date(r.createdAt).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }),
                    membersCount: Number(r.membersCount || 1)
                })));
            } catch (e) {
                console.error('[getServerInvitationsHandler] Error:', e);
            }
        }
        return reply.send([]);
    };

    const inviteUserToHubHandler = async (req, reply) => {
        await ensureTables();
        const inviterId = getReqUserId(req);
        const { hubId } = req.params;
        const { targetUserId, targetUsername } = req.body || {};
        if (!targetUserId && !targetUsername) {
            return reply.status(400).send({ success: false, message: 'Target user ID atau username wajib diisi' });
        }
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                let targetUser = null;
                if (targetUserId) targetUser = await getDbUserProfile(ds, targetUserId);
                if (!targetUser && targetUsername) targetUser = await findDbUser(ds, targetUsername);

                if (!targetUser) {
                    return reply.status(404).send({ success: false, code: 'USER_NOT_FOUND', message: 'Pengguna tidak ditemukan di database' });
                }

                // Check if already a member of the server
                const memberRows = await ds.query(
                    'SELECT 1 FROM anticeil_community_members WHERE hub_id = $1 AND user_id = $2',
                    [hubId, targetUser.id]
                );
                if (memberRows && memberRows.length > 0) {
                    return reply.send({ success: false, alreadyMember: true, message: `Pengguna @${targetUser.username || targetUser.name} sudah menjadi anggota server ini` });
                }

                // Check if already pending invitation
                const pendingRows = await ds.query(
                    'SELECT 1 FROM anticeil_server_invitations WHERE hub_id = $1 AND invitee_id = $2 AND status = $3',
                    [hubId, targetUser.id, 'pending']
                );
                if (pendingRows && pendingRows.length > 0) {
                    return reply.send({ success: false, alreadyInvited: true, message: `Undangan sudah pernah dikirim ke @${targetUser.username || targetUser.name}` });
                }

                const invId = `sinv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                await ds.query(
                    'INSERT INTO anticeil_server_invitations (id, hub_id, inviter_id, invitee_id, status) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (hub_id, invitee_id) DO UPDATE SET status = $5, created_at = NOW()',
                    [invId, hubId, inviterId, targetUser.id, 'pending']
                );

                if (app.io) {
                    app.io.emit('COMMUNITY_SERVER_INVITATION_RECEIVED', { hubId, inviteeId: targetUser.id });
                }

                return reply.send({ success: true, message: `Undangan ke server berhasil dikirim ke ${targetUser.name}!`, user: targetUser });
            } catch (e) {
                console.error('[inviteUserToHubHandler] Error:', e);
                return reply.status(500).send({ success: false, message: 'Gagal mengirim undangan server' });
            }
        }
        return reply.send({ success: true, message: 'Undangan tersimpan' });
    };

    const acceptServerInvitationHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const invRows = await ds.query(
                    'SELECT * FROM anticeil_server_invitations WHERE id = $1 AND invitee_id = $2',
                    [id, userId]
                );
                if (!invRows || !invRows[0]) {
                    return reply.status(404).send({ success: false, message: 'Undangan tidak ditemukan' });
                }
                const inv = invRows[0];
                const hubSafetyRows = await ds.query('SELECT safety_settings FROM anticeil_community_hubs WHERE id = $1 LIMIT 1', [inv.hub_id]);
                if (hubSafetyRows && hubSafetyRows[0] && hubSafetyRows[0].safety_settings) {
                    const safety = typeof hubSafetyRows[0].safety_settings === 'string' ? JSON.parse(hubSafetyRows[0].safety_settings) : hubSafetyRows[0].safety_settings;
                    if (safety.raidProtection?.autoPauseInvites) {
                        return reply.status(403).send({ success: false, message: 'Tautan undangan ke server ini sedang dijeda sementara karena proteksi Anti-Raid aktif.' });
                    }
                }
                const memId = `mem_${inv.hub_id}_${userId}`;
                await ds.query(
                    'INSERT INTO anticeil_community_members (id, hub_id, user_id, role, role_label) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (hub_id, user_id) DO NOTHING',
                    [memId, inv.hub_id, userId, 'member', 'Anggota']
                );
                await ds.query('DELETE FROM anticeil_server_invitations WHERE id = $1', [id]);

                // Fetch hub details to return to frontend
                const hubRows = await ds.query('SELECT * FROM anticeil_community_hubs WHERE id = $1', [inv.hub_id]);
                let hub = null;
                if (hubRows && hubRows[0]) {
                    const r = hubRows[0];
                    hub = {
                        id: r.id,
                        name: r.name,
                        iconType: r.icon_type || 'code',
                        initials: r.initials || (r.name || 'SV').slice(0, 2).toUpperCase(),
                        description: r.description || '',
                        inviteCode: r.invite_code,
                        color: r.color || 'bg-indigo-600',
                        iconUrl: r.icon_url || null,
                        role: 'member'
                    };
                }

                if (app.io) {
                    app.io.emit('COMMUNITY_MEMBER_JOINED', { hubId: inv.hub_id, userId });
                }

                return reply.send({ success: true, hub });
            } catch (e) {
                console.error('[acceptServerInvitationHandler] Error:', e);
                return reply.status(500).send({ success: false, message: 'Gagal menerima undangan server' });
            }
        }
        return reply.send({ success: true, id });
    };

    const rejectServerInvitationHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(
                    'DELETE FROM anticeil_server_invitations WHERE id = $1 AND invitee_id = $2',
                    [id, userId]
                );
                return reply.send({ success: true, id });
            } catch (e) {
                console.error('[rejectServerInvitationHandler] Error:', e);
            }
        }
        return reply.send({ success: true, id });
    };

    // ── MESSAGE REQUESTS HANDLERS ──
    const getMessageRequestsHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_message_requests WHERE receiver_id = $1 ORDER BY created_at DESC',
                    [userId]
                );
                return reply.send(rows.map(r => ({
                    id: r.id,
                    userId: r.sender_id,
                    name: r.sender_name,
                    username: r.sender_username,
                    avatar: r.sender_avatar,
                    initialMessage: r.initial_message,
                    isSpam: r.is_spam,
                    mutualServers: r.mutual_servers,
                    date: new Date(r.created_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
                })));
            } catch (e) {}
        }
        return reply.send([]);
    };

    const createMessageRequestHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const { receiverId, initialMessage, isSpam = false, mutualServers = 0 } = req.body || {};
        if (!receiverId) {
            return reply.status(400).send({ message: 'receiverId is required' });
        }
        const ds = await getDb();
        const id = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        let senderName = 'Pengguna Anticeil';
        let senderUsername = 'pengguna';
        let senderAvatar = null;
        if (ds && dbReady) {
            try {
                const uRows = await ds.query('SELECT name, email, avatar FROM "user" WHERE id = $1', [userId]);
                if (uRows && uRows[0]) {
                    senderName = uRows[0].name || senderName;
                    senderUsername = (uRows[0].email ? uRows[0].email.split('@')[0] : senderUsername);
                    senderAvatar = uRows[0].avatar || null;
                }
                await ds.query(
                    `INSERT INTO anticeil_message_requests (id, receiver_id, sender_id, sender_name, sender_username, sender_avatar, initial_message, is_spam, mutual_servers, created_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())`,
                    [id, receiverId, userId, senderName, senderUsername, senderAvatar, initialMessage || '', Boolean(isSpam), Number(mutualServers)]
                );
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const acceptMessageRequestHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        let targetDMChannel = null;
        if (ds && dbReady) {
            try {
                const reqRows = await ds.query('SELECT * FROM anticeil_message_requests WHERE id = $1', [id]);
                if (reqRows && reqRows[0]) {
                    const r = reqRows[0];
                    const chId = `dm_${[r.receiver_id, r.sender_id].sort().join('_')}`;
                    await ds.query(
                        `INSERT INTO anticeil_community_channels (id, name, category, hub_id, is_direct_message, dm_user_id)
                         VALUES ($1, $2, 'DIRECT MESSAGES', 'anticeil', true, $3)
                         ON CONFLICT (id) DO NOTHING`,
                        [chId, r.sender_name, r.sender_id]
                    );
                    targetDMChannel = { id: chId, name: r.sender_name, isDirectMessage: true, dmUserId: r.sender_id };
                }
                await ds.query('DELETE FROM anticeil_message_requests WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id, channel: targetDMChannel });
    };

    const ignoreMessageRequestHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_message_requests WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const spamMessageRequestHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('UPDATE anticeil_message_requests SET is_spam = TRUE WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    // ── NOTIFICATIONS HANDLERS ──
    const getNotificationsHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_notifications WHERE user_id = $1 OR user_id = $2 ORDER BY created_at DESC LIMIT 50',
                    [userId, 'all']
                );
                return reply.send(rows.map(r => ({
                    id: r.id,
                    actorId: r.actor_id,
                    actorName: r.actor_name,
                    actorAvatar: r.actor_avatar,
                    type: r.type,
                    title: r.title,
                    summary: r.summary,
                    channelId: r.channel_id,
                    channelName: r.channel_name,
                    hubId: r.hub_id,
                    isRead: r.is_read,
                    createdAt: r.created_at
                })));
            } catch (e) {}
        }
        return reply.send([]);
    };

    const markNotificationReadHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('UPDATE anticeil_notifications SET is_read = TRUE WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const markAllNotificationsReadHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('UPDATE anticeil_notifications SET is_read = TRUE WHERE user_id = $1 OR user_id = $2', [userId, 'all']);
            } catch (e) {}
        }
        return reply.send({ success: true });
    };

    const createNotificationHandler = async (req, reply) => {
        await ensureTables();
        const { actorName, title, summary = '', type = 'mention', channelId, channelName, hubId } = req.body || {};
        const id = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const userId = req.body?.userId || 'all';
        const actorId = req.body?.actorId || getReqUserId(req);
        const actorAvatar = req.body?.actorAvatar || null;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_notifications (id, user_id, actor_id, actor_name, actor_avatar, type, title, summary, channel_id, channel_name, hub_id, is_read) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
                    [id, userId, actorId, actorName, actorAvatar, type, title, summary, channelId || null, channelName || null, hubId || null, false]
                );
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    // ── CALENDAR EVENTS HANDLERS ──
    const getCalendarEventsHandler = async (req, reply) => {
        await ensureTables();
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                // Auto purge orphaned calendar events where channel or colony was deleted
                try {
                    await ds.query(`
                        DELETE FROM anticeil_calendar_events
                        WHERE (channel_id IS NOT NULL AND channel_id != '' AND channel_id NOT IN (SELECT id FROM anticeil_community_channels))
                           OR (hub_id IS NOT NULL AND hub_id != '' AND hub_id != 'anticeil' AND hub_id NOT IN (SELECT id FROM anticeil_community_hubs))
                    `);
                } catch (purgeErr) {}

                const rows = await ds.query('SELECT * FROM anticeil_calendar_events ORDER BY start_time ASC');
                return reply.send(rows.map(r => ({
                    id: r.id,
                    hubId: r.hub_id,
                    hubName: r.hub_name,
                    channelId: r.channel_id,
                    channelName: r.channel_name,
                    title: r.title,
                    description: r.description,
                    type: r.type,
                    startTime: r.start_time,
                    endTime: r.end_time,
                    status: r.status,
                    createdAt: r.created_at
                })));
            } catch (e) {}
        }
        return reply.send([]);
    };

    const createCalendarEventHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const { title, description = '', hubId = 'anticeil', hubName = 'Anticeil', channelId, channelName, type = 'meeting', startTime, endTime } = req.body || {};
        if (!title || !startTime) return reply.status(400).send({ message: 'Title and startTime required' });
        const id = `cal_ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const ds = await getDb();
        const event = {
            id,
            userId,
            hubId,
            hubName,
            channelId,
            channelName,
            title,
            description,
            type,
            startTime,
            endTime: endTime || null,
            status: 'scheduled',
            createdAt: new Date().toISOString()
        };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_calendar_events (id, user_id, hub_id, hub_name, channel_id, channel_name, title, description, type, start_time, end_time, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
                    [id, userId, hubId, hubName, channelId || null, channelName || null, title, description, type, startTime, endTime || null, 'scheduled']
                );
            } catch (e) {}
        }
        return reply.send(event);
    };

    const updateCalendarEventHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const { title, description, type, startTime, endTime, status, channelId, channelName, hubId, hubName } = req.body || {};
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(`
                    UPDATE anticeil_calendar_events
                    SET title = COALESCE($1, title),
                        description = COALESCE($2, description),
                        type = COALESCE($3, type),
                        start_time = COALESCE($4, start_time),
                        end_time = COALESCE($5, end_time),
                        status = COALESCE($6, status),
                        channel_id = COALESCE($7, channel_id),
                        channel_name = COALESCE($8, channel_name),
                        hub_id = COALESCE($9, hub_id),
                        hub_name = COALESCE($10, hub_name)
                    WHERE id = $11
                `, [title || null, description || null, type || null, startTime || null, endTime || null, status || null, channelId || null, channelName || null, hubId || null, hubName || null, id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const deleteCalendarEventHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_calendar_events WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    // ── ASSIGNMENTS HANDLERS ──
    const getAssignmentsHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const { channelId, hubId } = req.query || {};
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                // Auto purge orphaned assignments where channel or colony was deleted
                try {
                    await ds.query(`
                        DELETE FROM anticeil_assignments
                        WHERE (channel_id IS NOT NULL AND channel_id != '' AND channel_id NOT IN (SELECT id FROM anticeil_community_channels))
                           OR (hub_id IS NOT NULL AND hub_id != '' AND hub_id != 'anticeil' AND hub_id NOT IN (SELECT id FROM anticeil_community_hubs))
                    `);
                } catch (purgeErr) {}

                let query = 'SELECT * FROM anticeil_assignments';
                let params = [];
                if (channelId) {
                    query += ' WHERE channel_id = $1 ORDER BY created_at DESC';
                    params = [channelId];
                } else if (hubId) {
                    query += ' WHERE hub_id = $1 ORDER BY created_at DESC';
                    params = [hubId];
                } else {
                    query += ' WHERE (user_id = $1 OR user_id = $2) ORDER BY created_at DESC';
                    params = [userId, 'all'];
                }
                const rows = await ds.query(query, params);
                return reply.send(rows.map(r => ({
                    id: r.id,
                    title: r.title,
                    description: r.description,
                    columnId: r.column_id,
                    channelId: r.channel_id,
                    channelName: r.channel_name,
                    hubId: r.hub_id,
                    hubName: r.hub_name,
                    assigneeId: r.assignee_id || r.user_id,
                    assigneeName: r.assignee_name || 'Member',
                    assigneeAvatar: r.assignee_avatar || null,
                    priority: r.priority,
                    dueDate: r.due_date,
                    tags: typeof r.tags === 'string' ? JSON.parse(r.tags || '[]') : (r.tags || []),
                    completedAt: r.completed_at,
                    createdAt: r.created_at
                })));
            } catch (e) {}
        }
        return reply.send([]);
    };

    const createAssignmentHandler = async (req, reply) => {
        await ensureTables();
        const userId = getReqUserId(req);
        const {
            id: reqId,
            title,
            description = '',
            columnId = 'todo',
            channelId = 'kanban-dev',
            channelName = 'tugas-tim',
            hubId = 'anticeil',
            hubName = 'Anticeil Official',
            assigneeId,
            assigneeName,
            assigneeAvatar,
            priority = 'medium',
            dueDate,
            tags = []
        } = req.body || {};
        if (!title) return reply.status(400).send({ message: 'Title is required' });
        const id = reqId || `assign_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const ds = await getDb();
        const tagsJson = JSON.stringify(tags);
        const now = new Date().toISOString();
        const finalAssigneeId = assigneeId || userId;
        const finalAssigneeName = assigneeName || 'Member';
        const finalAssigneeAvatar = assigneeAvatar || null;
        const assignment = {
            id,
            title,
            description,
            columnId,
            channelId,
            channelName,
            hubId,
            hubName,
            assigneeId: finalAssigneeId,
            assigneeName: finalAssigneeName,
            assigneeAvatar: finalAssigneeAvatar,
            priority,
            dueDate,
            tags,
            createdAt: now
        };
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_assignments (id, user_id, title, description, column_id, channel_id, channel_name, hub_id, hub_name, assignee_id, assignee_name, assignee_avatar, priority, due_date, tags, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)',
                    [id, userId, title, description, columnId, channelId, channelName, hubId, hubName, finalAssigneeId, finalAssigneeName, finalAssigneeAvatar, priority, dueDate || null, tagsJson, now, now]
                );
            } catch (e) {}
        }
        return reply.send(assignment);
    };

    const updateAssignmentHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const { columnId, title, description, priority, dueDate, isCompleted, completedAt: reqCompletedAt } = req.body || {};
        const ds = await getDb();
        const completedAt = reqCompletedAt !== undefined ? reqCompletedAt : (isCompleted || columnId === 'done' ? new Date().toISOString() : null);
        if (ds && dbReady) {
            try {
                await ds.query(
                    'UPDATE anticeil_assignments SET column_id = COALESCE($1, column_id), title = COALESCE($2, title), description = COALESCE($3, description), priority = COALESCE($4, priority), due_date = COALESCE($5, due_date), completed_at = $6, updated_at = NOW() WHERE id = $7',
                    [columnId || null, title || null, description || null, priority || null, dueDate || null, completedAt, id]
                );
            } catch (e) {}
        }
        return reply.send({ success: true, id, columnId, completedAt });
    };

    const deleteAssignmentHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_assignments WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    // ── CALL LOGS HANDLERS ──
    const getCallLogsHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.query?.userId || getReqUserId(req);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_call_logs WHERE user_id = $1 OR user_id = $2 OR user_id = $3 ORDER BY timestamp DESC LIMIT 50',
                    [userId, 'all', 'default-user']
                );
                const items = [];
                for (const r of rows) {
                    let avatar = r.peer_avatar;
                    if ((!avatar || avatar.includes('logo.')) && r.peer_id) {
                        const u = await getDbUserProfile(ds, r.peer_id);
                        if (u && u.avatar && !u.avatar.includes('logo.')) {
                            avatar = u.avatar;
                        }
                    }
                    items.push({
                        id: r.id,
                        peerId: r.peer_id,
                        peerName: r.peer_name,
                        peerAvatar: avatar,
                        type: r.type,
                        isVideo: r.is_video,
                        duration: r.duration,
                        timestamp: r.timestamp,
                        colonyId: r.colony_id || null,
                        hubName: r.hub_name || null,
                        hubIcon: r.hub_icon || null,
                        isDm: r.is_dm !== false,
                    });
                }
                return reply.send(items);
            } catch (e) {}
        }
        return reply.send([]);
    };

    const createCallLogHandler = async (req, reply) => {
        await ensureTables();
        const userId = req.body?.userId || getReqUserId(req);
        const {
            peerId,
            peerName,
            peerAvatar = null,
            type = 'outgoing',
            isVideo = false,
            duration = null,
            colonyId = null,
            hubName = null,
            hubIcon = null,
            isDm = true,
        } = req.body || {};
        const id = `call_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const ds = await getDb();
        const now = new Date().toISOString();
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_call_logs (id, user_id, peer_id, peer_name, peer_avatar, type, is_video, duration, timestamp, created_at, colony_id, hub_name, hub_icon, is_dm) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)',
                    [id, userId, peerId, peerName, peerAvatar, type, isVideo, duration, now, now, colonyId, hubName, hubIcon, isDm]
                );
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    const deleteCallLogHandler = async (req, reply) => {
        await ensureTables();
        const { id } = req.params;
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query('DELETE FROM anticeil_call_logs WHERE id = $1', [id]);
            } catch (e) {}
        }
        return reply.send({ success: true, id });
    };

    // --- ZERO-QUOTA YOUTUBE SEARCH & TRENDING SCRAPER (UNLIMITED) ---
    const ytScrapeCache = new Map();
    const getYouTubeSearchHandler = async (req, reply) => {
        const query = (req.query?.q || '').trim();
        const category = (req.query?.category || '').trim();
        const page = Math.max(1, parseInt(req.query?.page || '1', 10) || 1);
        const cacheKey = `${query ? `q:${query.toLowerCase()}` : `cat:${category || 'trending'}`}:p:${page}`;

        const cached = ytScrapeCache.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < 1000 * 60 * 30) {
            return reply.send({ items: cached.items, page, hasMore: cached.items.length > 0 });
        }

        const DISCOVERY_QUERIES = [
            'trending music videos',
            'popular gaming highlights',
            'lofi hip hop beats live',
            'indonesian trending music',
            'tech review documentary',
            'anime ost live concert',
            'street food travel vlog',
            'acoustic chill playlist',
        ];
        const SEARCH_PAGE_SUFFIXES = ['', 'official', 'live', 'mix', 'full', 'highlights'];

        let effectiveQuery = query;
        if (!effectiveQuery && page > 1) {
            effectiveQuery = DISCOVERY_QUERIES[(page - 2) % DISCOVERY_QUERIES.length];
        } else if (effectiveQuery && page > 1) {
            const suffix = SEARCH_PAGE_SUFFIXES[(page - 1) % SEARCH_PAGE_SUFFIXES.length];
            if (suffix) effectiveQuery = `${effectiveQuery} ${suffix}`;
        }

        try {
            const searchUrl = effectiveQuery
                ? `https://www.youtube.com/results?search_query=${encodeURIComponent(effectiveQuery)}`
                : `https://www.youtube.com/feed/trending`;

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 6500);

            const res = await fetch(searchUrl, {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                }
            });
            clearTimeout(timeoutId);

            if (!res.ok) {
                return reply.send({ items: cached ? cached.items : [] });
            }

            const html = await res.text();
            const match = html.match(/ytInitialData\s*=\s*({.+?});<\/script>/);
            if (!match) {
                return reply.send({ items: cached ? cached.items : [] });
            }

            const json = JSON.parse(match[1]);
            const items = [];

            // 1. Search Results extraction
            const searchContents = json.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents;
            if (Array.isArray(searchContents)) {
                for (const section of searchContents) {
                    const itemSection = section.itemSectionRenderer?.contents;
                    if (Array.isArray(itemSection)) {
                        for (const item of itemSection) {
                            const v = item.videoRenderer;
                            if (v && v.videoId) {
                                items.push({
                                    id: v.videoId,
                                    title: v.title?.runs?.[0]?.text || 'YouTube Video',
                                    channel: v.ownerText?.runs?.[0]?.text || 'YouTube',
                                    duration: v.lengthText?.simpleText || '',
                                    views: v.viewCountText?.simpleText || '',
                                    uploadedAt: v.publishedTimeText?.simpleText || '',
                                    thumbnail: v.thumbnail?.thumbnails?.slice(-1)[0]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`
                                });
                            }
                        }
                    }
                }
            }

            // 2. Trending / Feed extraction
            if (items.length === 0) {
                const tabs = json.contents?.twoColumnBrowseResultsRenderer?.tabs;
                if (Array.isArray(tabs)) {
                    for (const tab of tabs) {
                        const tabContents = tab.tabRenderer?.content?.sectionListRenderer?.contents;
                        if (Array.isArray(tabContents)) {
                            for (const sec of tabContents) {
                                const subItems = sec.itemSectionRenderer?.contents?.[0]?.shelfRenderer?.content?.expandedShelfContentsRenderer?.items;
                                if (Array.isArray(subItems)) {
                                    for (const it of subItems) {
                                        const v = it.videoRenderer;
                                        if (v && v.videoId) {
                                            items.push({
                                                id: v.videoId,
                                                title: v.title?.runs?.[0]?.text || 'YouTube Video',
                                                channel: v.ownerText?.runs?.[0]?.text || 'YouTube',
                                                duration: v.lengthText?.simpleText || '',
                                                views: v.viewCountText?.simpleText || '',
                                                uploadedAt: v.publishedTimeText?.simpleText || '',
                                                thumbnail: v.thumbnail?.thumbnails?.slice(-1)[0]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            const limitedItems = items.slice(0, 16);
            if (limitedItems.length > 0) {
                ytScrapeCache.set(cacheKey, { timestamp: Date.now(), items: limitedItems });
            }
            return reply.send({ items: limitedItems, page, hasMore: limitedItems.length > 0 && page < 10 });
        } catch (err) {
            const fallbackItems = cached ? cached.items : [];
            return reply.send({ items: fallbackItems, page, hasMore: false });
        }
    };

    // --- COLONY WEBHOOKS & BOT INTEGRATIONS SYSTEM ---
    const getColonyWebhooksHandler = async (req, reply) => {
        const ds = await getDb();
        const colonyId = req.params?.colonyId;
        if (!colonyId) return reply.status(400).send({ error: 'colonyId is required' });

        if (ds) {
            try {
                const rows = await ds.query(`
                    SELECT w.*, c.name as channel_name
                    FROM anticeil_colony_webhooks w
                    LEFT JOIN anticeil_community_channels c ON c.id = w.channel_id
                    WHERE w.colony_id = $1
                    ORDER BY w.created_at DESC
                `, [colonyId]);

                const webhooks = (rows || []).map(r => ({
                    id: r.id,
                    colonyId: r.colony_id,
                    channelId: r.channel_id,
                    channelName: r.channel_name || 'general',
                    name: r.name,
                    avatarUrl: r.avatar_url,
                    token: r.token,
                    url: `/api/v1/webhooks/${r.id}/${r.token}`,
                    createdAt: r.created_at
                }));
                return reply.send(webhooks);
            } catch (e) {
                app.log.error({ e }, '[Colony Webhook] Error fetching webhooks');
            }
        }
        return reply.send([]);
    };

    const createColonyWebhookHandler = async (req, reply) => {
        const ds = await getDb();
        const colonyId = req.params?.colonyId;
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { name, channelId, avatarUrl } = req.body || {};

        if (!colonyId || !channelId) {
            return reply.status(400).send({ error: 'colonyId and channelId are required' });
        }

        const webhookId = `wh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const token = `tok_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
        const cleanName = (name && String(name).trim()) || 'Captain Hook';

        if (ds) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_colony_webhooks (id, colony_id, channel_id, name, avatar_url, token, created_by, created_at, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
                `, [webhookId, colonyId, channelId, cleanName, avatarUrl || null, token, currentUserId]);

                await recordAuditLog(ds, colonyId, 'WEBHOOK_CREATE', req.principal?.name || 'Admin', cleanName, { channelId });

                return reply.send({
                    id: webhookId,
                    colonyId,
                    channelId,
                    name: cleanName,
                    avatarUrl: avatarUrl || null,
                    token,
                    url: `/api/v1/webhooks/${webhookId}/${token}`,
                    createdAt: new Date().toISOString()
                });
            } catch (e) {
                app.log.error({ e }, '[Colony Webhook] Error creating webhook');
                return reply.status(500).send({ error: 'Failed to create webhook' });
            }
        }
        return reply.status(500).send({ error: 'Database not available' });
    };

    const deleteColonyWebhookHandler = async (req, reply) => {
        const ds = await getDb();
        const { colonyId, webhookId } = req.params || {};
        if (ds && webhookId) {
            try {
                await ds.query('DELETE FROM anticeil_colony_webhooks WHERE id = $1 AND colony_id = $2', [webhookId, colonyId]);
                await recordAuditLog(ds, colonyId, 'WEBHOOK_DELETE', req.principal?.name || 'Admin', webhookId);
                return reply.send({ success: true, id: webhookId });
            } catch (e) {
                app.log.error({ e }, '[Colony Webhook] Error deleting webhook');
            }
        }
        return reply.send({ success: false });
    };

    const getMyColonyWebhooksHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = getReqUserId(req);
        if (!ds || !currentUserId || currentUserId === 'default-user') {
            return reply.send([]);
        }
        try {
            const rows = await ds.query(`
                SELECT w.*, c.name AS channel_name, h.name AS colony_name, h.icon_url AS colony_icon
                FROM anticeil_colony_webhooks w
                LEFT JOIN anticeil_community_channels c ON c.id = w.channel_id
                LEFT JOIN anticeil_community_hubs h ON h.id = w.colony_id
                WHERE w.created_by = $1
                ORDER BY w.created_at DESC
            `, [currentUserId]);

            const webhooks = (rows || []).map(r => ({
                id: r.id,
                colonyId: r.colony_id,
                colonyName: r.colony_name || 'Colony',
                colonyIcon: r.colony_icon || null,
                channelId: r.channel_id,
                channelName: r.channel_name || 'general',
                name: r.name,
                avatarUrl: r.avatar_url,
                token: r.token,
                url: `/api/v1/webhooks/${r.id}/${r.token}`,
                createdAt: r.created_at
            }));
            return reply.send(webhooks);
        } catch (e) {
            app.log.error({ e }, '[Colony Webhook] Error fetching user webhooks');
            return reply.send([]);
        }
    };

    const publicWebhookIngestHandler = async (req, reply) => {
        const ds = await getDb();
        const { webhookId, token } = req.params || {};
        const body = req.body || {};

        if (!webhookId || !token) {
            return reply.status(400).send({ error: 'Invalid webhook URL' });
        }

        let webhook = null;
        if (ds) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_colony_webhooks WHERE id = $1 AND token = $2 LIMIT 1',
                    [webhookId, token]
                );
                if (rows && rows[0]) {
                    webhook = rows[0];
                }
            } catch (e) {
                app.log.error({ e }, '[Colony Webhook] Error resolving webhook from DB');
            }
        }

        if (!webhook) {
            return reply.status(404).send({ error: 'Webhook not found or invalid token' });
        }

        const content = typeof body.content === 'string' ? body.content.trim() : (body.message ? String(body.message).trim() : '');
        const attachments = Array.isArray(body.attachments) ? body.attachments : [];
        if (!content && attachments.length === 0) {
            return reply.status(400).send({ error: 'content or attachments required' });
        }

        const botName = String(body.username || body.botName || webhook.name || 'Webhook Bot').trim();
        const botAvatar = body.avatar_url || body.botAvatar || webhook.avatar_url || null;

        req.body = {
            ...body,
            channelId: webhook.channel_id,
            hubId: webhook.colony_id,
            botName,
            botAvatar,
            content,
            attachments
        };

        return botWebhookHandler(req, reply);
    };

    app.get('/v1/colonies/:colonyId/webhooks', getColonyWebhooksHandler);
    app.post('/v1/colonies/:colonyId/webhooks', createColonyWebhookHandler);
    app.delete('/v1/colonies/:colonyId/webhooks/:webhookId', deleteColonyWebhookHandler);
    app.get('/v1/colonies/:hubId/apps', getColonyAppsHandler);
    app.post('/v1/colonies/:hubId/apps/:appId/install', installColonyAppHandler);
    app.delete('/v1/colonies/:hubId/apps/:appId', uninstallColonyAppHandler);
    app.put('/v1/colonies/:hubId/apps/:appId/permissions', updateColonyAppPermissionsHandler);
    app.get('/v1/colonies/:hubId/safety/incidents', getHubSafetyIncidentsHandler);
    app.all('/v1/webhooks/:webhookId/:token', publicWebhookIngestHandler);
    app.all('/api/v1/webhooks/:webhookId/:token', publicWebhookIngestHandler);

    // ── SHOP HANDLERS (Anticeil Native Animated Cosmetics Shop) ──
    const INITIAL_SHOP_ITEMS = [];

    const defaultShopCollections = [];

    function isGifAssetUrl(url) {
        if (!url || typeof url !== 'string') return false;
        const lower = url.trim().toLowerCase();
        if (lower.startsWith('data:image/gif')) return true;
        const clean = lower.split('?')[0].split('#')[0];
        return clean.endsWith('.gif');
    }

    function sanitizeShopItems(items) {
        if (!Array.isArray(items)) return [];
        return items.filter(i => {
            if (!i) return false;
            if (
                i.collection === 'Zenless Zone Zero' ||
                i.collection === 'Deadpool & Wolverine' ||
                i.collection === 'Dead by Daylight' ||
                String(i.name || '').includes('Miyabi') ||
                String(i.name || '').includes('Ellen Joe') ||
                String(i.name || '').includes('Burnice') ||
                String(i.name || '').includes('Deadpool') ||
                String(i.name || '').includes('Wolverine') ||
                String(i.name || '').includes('Trapper')
            ) {
                return false;
            }
            const assetUrl = i.gifUrl || i.bannerUrl || i.previewIcon || '';
            return isGifAssetUrl(assetUrl);
        });
    }

    const memoryKv = new Map();
    async function kvGet(key, defaultValue) {
        await ensureTables();
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                const rows = await ds.query('SELECT value FROM anticeil_key_value WHERE key = $1 LIMIT 1', [key]);
                if (rows && rows.length > 0 && rows[0].value) {
                    return typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
                }
            } catch (e) {}
        }
        return memoryKv.has(key) ? memoryKv.get(key) : defaultValue;
    }

    async function kvSet(key, value) {
        await ensureTables();
        memoryKv.set(key, value);
        const ds = await getDb();
        if (ds && dbReady) {
            try {
                await ds.query(
                    'INSERT INTO anticeil_key_value (key, value, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()',
                    [key, JSON.stringify(value)]
                );
            } catch (e) {}
        }
        return value;
    }

    const getShopItemsHandler = async (req, reply) => {
        const query = req.query || {};
        const cat = (query.category || '').toLowerCase().trim();
        const col = (query.collection || '').toLowerCase().trim();
        const q = (query.q || '').toLowerCase().trim();

        const rawStored = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
        const storedItems = sanitizeShopItems(rawStored);
        if (storedItems.length !== (rawStored && rawStored.length)) {
            await kvSet('community_shop_items', storedItems);
        }

        let filtered = [...storedItems];
        if (cat && cat !== 'all') {
            filtered = filtered.filter(it => it.category && it.category.toLowerCase() === cat);
        }
        if (col && col !== 'all') {
            filtered = filtered.filter(it => it.collection && it.collection.toLowerCase() === col);
        }
        if (q) {
            filtered = filtered.filter(it =>
                (it.name && it.name.toLowerCase().includes(q)) ||
                (it.description && it.description.toLowerCase().includes(q)) ||
                (it.collection && it.collection.toLowerCase().includes(q))
            );
        }
        return reply.send(filtered);
    };

    const createShopItemHandler = async (req, reply) => {
        const body = req.body || {};
        const primaryAsset = body.gifUrl || body.bannerUrl || body.previewIcon || '';
        if (!isGifAssetUrl(primaryAsset)) {
            return reply.status(400).send({
                success: false,
                message: 'Semua item Shop wajib bertipe animasi GIF (.gif). Gambar statis tidak diperbolehkan.',
            });
        }
        const newItem = {
            id: body.id || `shop_custom_${Date.now()}`,
            name: body.name || 'Custom Product',
            collection: body.collection || 'Anticeil Custom',
            category: body.category || 'avatar_decoration',
            description: body.description || 'Eksklusif dibuat oleh komunitas.',
            priceIdr: Number(body.priceIdr) || 78000,
            priceDew: Number(body.priceDew) || Number(body.priceOrbs) || 600,
            priceOrbs: Number(body.priceDew) || Number(body.priceOrbs) || 600,
            discountPercent: body.discountPercent ? Number(body.discountPercent) : undefined,
            gifUrl: body.gifUrl || primaryAsset,
            bannerUrl: body.bannerUrl || primaryAsset,
            previewIcon: body.previewIcon || primaryAsset,
            badge: body.badge || 'Baru',
            featured: Boolean(body.featured),
            createdAt: new Date().toISOString()
        };

        const rawStored = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
        const storedItems = sanitizeShopItems(rawStored);
        const updated = [newItem, ...storedItems];
        await kvSet('community_shop_items', updated);

        return reply.send({
            success: true,
            message: 'Item berhasil ditambahkan ke katalog Shop!',
            item: newItem,
            items: updated
        });
    };

    const deleteShopItemHandler = async (req, reply) => {
        const { itemId } = req.params || {};
        const rawStored = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
        const storedItems = sanitizeShopItems(rawStored);
        const updated = storedItems.filter(i => i.id !== itemId);
        await kvSet('community_shop_items', updated);

        return reply.send({
            success: true,
            message: 'Item berhasil dihapus dari katalog Shop!',
            deletedId: itemId
        });
    };

    const getShopFeaturedHandler = async (req, reply) => {
        const rawStored = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
        const storedItems = sanitizeShopItems(rawStored);
        const featuredItems = storedItems.filter(it => it.featured);

        const sanitizeCollections = (cols) => {
            if (!Array.isArray(cols)) return [];
            return cols.filter(c =>
                c &&
                c.id !== 'zenless_zone_zero' &&
                c.id !== 'deadpool_wolverine' &&
                c.id !== 'dead_by_daylight' &&
                !String(c.name || '').includes('Zenless') &&
                !String(c.name || '').includes('Marvel') &&
                !String(c.name || '').includes('Deadpool') &&
                !String(c.name || '').includes('Daylight')
            );
        };

        const rawCollections = await kvGet('community_shop_collections', []);
        const collections = sanitizeCollections(rawCollections);

        return reply.send({
            heroCollection: collections[0] || null,
            collections,
            featuredItems
        });
    };

    const updateShopFeaturedHandler = async (req, reply) => {
        const { collections } = req.body || {};
        if (Array.isArray(collections)) {
            await kvSet('community_shop_collections', collections);
        }
        return reply.send({ success: true, message: 'Featured collections berhasil diperbarui!' });
    };

    const getShopBalanceHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const balanceKey = `community_shop_balance_${userId}`;
        const stored = await kvGet(balanceKey, null);
        let currentDew = 0;
        if (stored && typeof stored.dew === 'number') {
            const claimed = await kvGet(`community_quests_claimed_${userId}`, []);
            if (stored.dew === 1500 && (!claimed || claimed.length === 0)) {
                currentDew = 0;
                await kvSet(balanceKey, { dew: 0, orbs: 0, currencyCode: stored.currencyCode || 'IDR' });
            } else {
                currentDew = stored.dew;
            }
        } else if (stored && typeof stored.orbs === 'number') {
            const claimed = await kvGet(`community_quests_claimed_${userId}`, []);
            if (stored.orbs === 1500 && (!claimed || claimed.length === 0)) {
                currentDew = 0;
                await kvSet(balanceKey, { dew: 0, orbs: 0, currencyCode: stored.currencyCode || 'IDR' });
            } else {
                currentDew = stored.orbs;
            }
        } else {
            currentDew = 0;
        }
        return reply.send({
            dew: currentDew,
            orbs: currentDew,
            currencyCode: stored?.currencyCode || 'IDR'
        });
    };

    const topupShopBalanceHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { amount = 500 } = req.body || {};
        const balanceKey = `community_shop_balance_${userId}`;
        const stored = await kvGet(balanceKey, { dew: 0, currencyCode: 'IDR' });
        let prevDew = typeof stored.dew === 'number' ? stored.dew : (typeof stored.orbs === 'number' ? stored.orbs : 0);
        if (prevDew === 1500) {
            const claimed = await kvGet(`community_quests_claimed_${userId}`, []);
            if (!claimed || claimed.length === 0) prevDew = 0;
        }
        const currentDew = prevDew + Number(amount);
        const newBalance = {
            dew: currentDew,
            orbs: currentDew,
            currencyCode: stored.currencyCode || 'IDR'
        };
        await kvSet(balanceKey, newBalance);
        return reply.send({
            success: true,
            message: `Berhasil menambahkan +${amount} Dew ke saldo Anda! 💧`,
            balance: newBalance
        });
    };

    const purchaseShopItemHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { itemId, currency = 'dew' } = req.body || {};

        const storedItems = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
        const targetItem = storedItems.find(i => i.id === itemId);
        if (!targetItem) {
            return reply.send({ success: false, message: 'Item tidak ditemukan di Shop.' });
        }

        const invKey = `community_shop_inventory_${userId}`;
        const inventory = await kvGet(invKey, []);
        if (inventory.some(i => i.id === itemId)) {
            return reply.send({ success: true, message: 'Item sudah dimiliki di inventaris Anda.', item: targetItem, alreadyOwned: true });
        }

        const balanceKey = `community_shop_balance_${userId}`;
        const stored = await kvGet(balanceKey, { dew: 0, currencyCode: 'IDR' });
        let currentDew = typeof stored.dew === 'number' ? stored.dew : (typeof stored.orbs === 'number' ? stored.orbs : 0);
        if (currentDew === 1500) {
            const claimed = await kvGet(`community_quests_claimed_${userId}`, []);
            if (!claimed || claimed.length === 0) currentDew = 0;
        }
        const cost = targetItem.priceDew || targetItem.priceOrbs || 600;

        if ((currency === 'dew' || currency === 'orbs') && currentDew < cost) {
            return reply.send({ success: false, message: 'Saldo Dew Anda tidak mencukupi untuk item ini.' });
        }

        const updatedDew = (currency === 'dew' || currency === 'orbs') ? currentDew - cost : currentDew;
        const newBalance = {
            dew: updatedDew,
            currencyCode: stored.currencyCode || 'IDR'
        };
        if (currency === 'dew' || currency === 'orbs') {
            await kvSet(balanceKey, newBalance);
        }

        const purchasedRecord = {
            ...targetItem,
            purchasedAt: new Date().toISOString(),
            transactionId: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        };
        const updatedInventory = [...inventory, purchasedRecord];
        await kvSet(invKey, updatedInventory);

        return reply.send({
            success: true,
            message: `Berhasil membeli ${targetItem.name}! 🎉`,
            item: purchasedRecord,
            newBalance
        });
    };

    const getShopInventoryHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const inventory = await kvGet(`community_shop_inventory_${userId}`, []);
        return reply.send(inventory);
    };

    const getShopWishlistHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user' || userId === 'anonymous') {
            return reply.send([]);
        }
        let wishlist = await kvGet(`community_shop_wishlist_${userId}`, null);
        if (!Array.isArray(wishlist)) {
            const ds = await getDb();
            if (ds && userId && userId !== 'default-user' && userId !== 'anonymous') {
                try {
                    const rows = await ds.query('SELECT widgets FROM anticeil_user_profiles WHERE user_id = $1 LIMIT 1', [userId]);
                    if (rows && rows.length > 0 && rows[0].widgets) {
                        const w = typeof rows[0].widgets === 'string' ? JSON.parse(rows[0].widgets) : rows[0].widgets;
                        if (Array.isArray(w.wishlist)) wishlist = w.wishlist;
                    }
                } catch (e) {}
            }
        }
        return reply.send(Array.isArray(wishlist) ? wishlist : []);
    };

    const toggleShopWishlistHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user' || userId === 'anonymous') {
            return reply.status(401).send({ success: false, message: 'Harap masuk terlebih dahulu', isWishlisted: false, wishlist: [] });
        }
        const { itemId } = req.params || {};

        const wishlistKey = `community_shop_wishlist_${userId}`;
        let currentWishlist = await kvGet(wishlistKey, null);
        const ds = await getDb();

        if (!Array.isArray(currentWishlist) && ds && userId && userId !== 'default-user' && userId !== 'anonymous') {
            try {
                const rows = await ds.query('SELECT widgets FROM anticeil_user_profiles WHERE user_id = $1 LIMIT 1', [userId]);
                if (rows && rows.length > 0 && rows[0].widgets) {
                    const w = typeof rows[0].widgets === 'string' ? JSON.parse(rows[0].widgets) : rows[0].widgets;
                    if (Array.isArray(w.wishlist)) currentWishlist = w.wishlist;
                }
            } catch (e) {}
        }
        if (!Array.isArray(currentWishlist)) {
            currentWishlist = [];
        }

        let updatedWishlist;
        let isWishlisted;

        if (currentWishlist.some(i => i.id === itemId)) {
            updatedWishlist = currentWishlist.filter(i => i.id !== itemId);
            isWishlisted = false;
        } else {
            const rawStored = await kvGet('community_shop_items', INITIAL_SHOP_ITEMS);
            const storedItems = sanitizeShopItems(rawStored);
            let target = storedItems.find(i => i.id === itemId);
            if (!target && req.body && req.body.item) {
                target = req.body.item;
            }
            if (!target && req.body && req.body.name) {
                target = {
                    id: itemId,
                    name: req.body.name,
                    category: req.body.category || 'avatar_decoration',
                    collection: req.body.collection || 'Anticeil Custom',
                    description: req.body.description || `Item wishlist: ${req.body.name}`,
                    priceDew: Number(req.body.priceDew) || 400,
                    priceIdr: Number(req.body.priceIdr) || 40000,
                    previewIcon: req.body.previewIcon || '✨'
                };
            }
            if (target) {
                updatedWishlist = [...currentWishlist, target];
                isWishlisted = true;
            } else {
                updatedWishlist = currentWishlist;
                isWishlisted = false;
            }
        }

        await kvSet(wishlistKey, updatedWishlist);

        // Also synchronize into PostgreSQL anticeil_user_profiles table
        if (ds && userId && userId !== 'default-user' && userId !== 'anonymous') {
            try {
                await ds.query(`
                    UPDATE anticeil_user_profiles
                    SET widgets = jsonb_set(COALESCE(widgets, '{}'::jsonb), '{wishlist}', $1::jsonb),
                        updated_at = NOW()
                    WHERE user_id = $2
                `, [JSON.stringify(updatedWishlist), userId]);
            } catch (e) {}
        }

        return reply.send({ success: true, isWishlisted, wishlist: updatedWishlist });
    };

    const equipShopItemHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { itemId, slot } = req.body || {};

        const profileKey = `community_user_profile_${userId}`;
        const currentProfile = await kvGet(profileKey, {});
        const updatedProfile = {
            ...currentProfile,
            [slot]: itemId,
            updatedAt: new Date().toISOString()
        };
        await kvSet(profileKey, updatedProfile);
        return reply.send({ success: true, slot, itemId, profile: updatedProfile });
    };

    // --- COLONY CATEGORIES HANDLERS ---
    const getColonyCategoriesHandler = async (req, reply) => {
        const query = req.query || {};
        const colonyId = query.colonyId || 'global';
        const raw = await kvGet(`colony_categories_${colonyId}`, []);
        return reply.send(raw);
    };
    const createColonyCategoryHandler = async (req, reply) => {
        const body = req.body || {};
        const colonyId = body.colonyId || 'global';
        const key = `colony_categories_${colonyId}`;
        const current = await kvGet(key, []);
        const updated = [body, ...current.filter(c => c.id !== body.id)];
        await kvSet(key, updated);
        return reply.send(body);
    };
    const updateColonyCategoryHandler = async (req, reply) => {
        const { id } = req.params || {};
        const body = req.body || {};
        const colonyId = body.colonyId || 'global';
        const key = `colony_categories_${colonyId}`;
        const current = await kvGet(key, []);
        const updated = current.map(c => c.id === id ? { ...c, ...body } : c);
        await kvSet(key, updated);
        return reply.send({ success: true, id });
    };
    const deleteColonyCategoryHandler = async (req, reply) => {
        const { id } = req.params || {};
        const query = req.query || {};
        const colonyId = query.colonyId || 'global';
        const key = `colony_categories_${colonyId}`;
        const current = await kvGet(key, []);
        await kvSet(key, current.filter(c => c.id !== id));
        return reply.send({ success: true, id });
    };

    // --- COMMUNITY APPS HANDLERS ---
    const getCommunityAppsHandler = async (req, reply) => {
        const apps = await kvGet('community_apps', []);
        return reply.send(apps);
    };
    const createCommunityAppHandler = async (req, reply) => {
        const body = req.body || {};
        const apps = await kvGet('community_apps', []);
        const updated = [body, ...apps.filter(a => a.id !== body.id)];
        await kvSet('community_apps', updated);
        return reply.send(body);
    };
    const updateCommunityAppHandler = async (req, reply) => {
        const { id } = req.params || {};
        const body = req.body || {};
        const apps = await kvGet('community_apps', []);
        const updated = apps.map(a => a.id === id ? { ...a, ...body } : a);
        await kvSet('community_apps', updated);
        return reply.send({ success: true, id });
    };
    const deleteCommunityAppHandler = async (req, reply) => {
        const { id } = req.params || {};
        const apps = await kvGet('community_apps', []);
        await kvSet('community_apps', apps.filter(a => a.id !== id));
        return reply.send({ success: true, id });
    };

    // --- ACTIVITIES CATALOG HANDLERS (with live colonyCount & locked developer/counts) ---
    const countAppColoniesFromKv = async (appId) => {
        const colonies = await kvGet('community_colonies', []);
        if (!Array.isArray(colonies)) return 0;
        return colonies.filter(c => Array.isArray(c && c.installedApps) && c.installedApps.some(ia => ia && ia.id === appId)).length;
    };
    const BUILTIN_BANNER_MAP = {
        'anticeil-flow': '/images/apps/anticeil-flow-banner.svg',
        'watch-together': '/images/apps/watch-together-banner.svg',
        'tradingview': '/images/apps/tradingview-banner.svg',
        'chess': '/images/apps/anticeil-chess-banner.svg',
        'whiteboard': '/images/apps/jamspace-whiteboard-banner.svg',
        'screenshare': '/images/apps/share-screen-banner.svg',
    };
    const normalizeActivityCatalogItem = (item, count) => {
        if (!item) return item;
        const developer = item.developer === 'Anticeil Native' ? 'Anticeil Official' : item.developer;
        const overrideBanner = BUILTIN_BANNER_MAP[item.id];
        const bannerImage = (overrideBanner && (!item.bannerImage || String(item.bannerImage).includes('unsplash.com')))
            ? overrideBanner
            : item.bannerImage;
        return { ...item, developer, bannerImage, colonyCount: count, serverCount: `${count} Colony` };
    };
    const getActivitiesCatalogHandler = async (req, reply) => {
        const list = await kvGet('community_activities_catalog', []);
        const colonies = await kvGet('community_colonies', []);
        const enriched = (Array.isArray(list) ? list : []).map(item => {
            const count = Array.isArray(colonies)
                ? colonies.filter(c => Array.isArray(c && c.installedApps) && c.installedApps.some(ia => ia && ia.id === item.id)).length
                : 0;
            return normalizeActivityCatalogItem(item, count);
        });
        return reply.send(enriched);
    };
    const getActivityCatalogByIdHandler = async (req, reply) => {
        const { id } = req.params || {};
        const list = await kvGet('community_activities_catalog', []);
        const item = (Array.isArray(list) ? list : []).find(a => a.id === id);
        const count = await countAppColoniesFromKv(id);
        if (!item) {
            return reply.send({ id, colonyCount: count, serverCount: `${count} Colony` });
        }
        return reply.send(normalizeActivityCatalogItem(item, count));
    };
    const createActivityCatalogHandler = async (req, reply) => {
        const body = req.body || {};
        const { serverCount: _sc, colonyCount: _cc, ...cleanBody } = body;
        const user = req.user || {};
        const creatorName = (user.firstName || user.lastName)
            ? `${user.firstName || ''} ${user.lastName || ''}`.trim()
            : (user.username || user.email || cleanBody.developer || 'Pengembang Anticeil');
        const newApp = {
            ...cleanBody,
            id: cleanBody.id || `app_${Date.now()}`,
            developer: creatorName,
            creatorId: getReqUserId(req) || cleanBody.creatorId,
            creatorEmail: user.email || cleanBody.creatorEmail,
            createdAt: new Date().toISOString(),
        };
        const list = await kvGet('community_activities_catalog', []);
        const updated = [newApp, ...(Array.isArray(list) ? list : []).filter(a => a.id !== newApp.id)];
        await kvSet('community_activities_catalog', updated);
        const count = await countAppColoniesFromKv(newApp.id);
        return reply.send({ ...newApp, colonyCount: count, serverCount: `${count} Colony` });
    };
    const updateActivityCatalogHandler = async (req, reply) => {
        const { id } = req.params || {};
        const body = req.body || {};
        const email = String(body.userEmail || req.headers['x-user-email'] || (req.user && req.user.email) || '').toLowerCase().trim();
        const list = await kvGet('community_activities_catalog', []);
        const arr = Array.isArray(list) ? list : [];
        const index = arr.findIndex(a => a.id === id);
        const existing = index !== -1 ? arr[index] : null;
        const isCreator = existing && ((existing.creatorEmail && existing.creatorEmail.toLowerCase().trim() === email && email !== '') || existing.isCustom);
        if (email !== 'anticeil.official@gmail.com' && !isCreator) {
            return reply.status(403).send({ error: 'Akses ditolak: Hanya pemilik aplikasi atau akun resmi yang diizinkan mengedit metadata aplikasi.' });
        }
        const { userEmail: _ue, developer: _dev, serverCount: _sc, colonyCount: _cc, ...cleanBody } = body;
        const count = await countAppColoniesFromKv(id);
        if (index === -1) {
            const newApp = { ...cleanBody, id, developer: (existing && existing.developer) || 'Pengembang Anticeil' };
            await kvSet('community_activities_catalog', [newApp, ...arr]);
            return reply.send({ ...newApp, colonyCount: count, serverCount: `${count} Colony` });
        }
        const updatedApp = { ...arr[index], ...cleanBody, id };
        arr[index] = updatedApp;
        await kvSet('community_activities_catalog', arr);
        return reply.send({ ...updatedApp, colonyCount: count, serverCount: `${count} Colony` });
    };
    const deleteActivityCatalogHandler = async (req, reply) => {
        const { id } = req.params || {};
        const list = await kvGet('community_activities_catalog', []);
        await kvSet('community_activities_catalog', (Array.isArray(list) ? list : []).filter(a => a.id !== id));
        return reply.send({ success: true, id });
    };

    // --- COLONY SSO AUTO-JOIN HANDLER ---
    const ssoAutoJoinHandler = async (req, reply) => {
        const { email } = req.body || {};
        if (!email || !String(email).includes('@')) {
            return reply.send({ success: false, joinedColonies: [] });
        }
        const domain = String(email).split('@')[1]?.toLowerCase().trim();
        if (!domain) return reply.send({ success: false, joinedColonies: [] });
        const colonies = await kvGet('community_colonies', []);
        const joinedColonies = [];
        for (const colony of (Array.isArray(colonies) ? colonies : [])) {
            const ssoActive = colony.ssoEnabled !== false;
            const allowedDomains = Array.isArray(colony.allowedEmailDomains)
                ? colony.allowedEmailDomains.map(d => String(d).toLowerCase().trim().replace(/^@/, ''))
                : [];
            if (ssoActive && allowedDomains.includes(domain)) {
                joinedColonies.push(colony);
            }
        }
        return reply.send({ success: true, joinedColonies });
    };

    // --- AI COMMAND CENTER SESSIONS HANDLERS ---
    const getAiSessionsHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const sessions = await kvGet(`ai_sessions_${userId}`, []);
        return reply.send(sessions);
    };
    const createAiSessionHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const body = req.body || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        const updated = [body, ...sessions.filter(s => s.id !== body.id)];
        await kvSet(key, updated);
        return reply.send(body);
    };
    const updateAiSessionHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const body = req.body || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        const updated = sessions.map(s => s.id === id ? { ...s, ...body } : s);
        await kvSet(key, updated);
        return reply.send({ success: true, id });
    };
    const updateAiSessionMessagesHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const body = req.body || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        const updated = sessions.map(s => s.id === id ? { ...s, messages: body.messages || [] } : s);
        await kvSet(key, updated);
        return reply.send({ success: true, id });
    };
    const pinAiSessionHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const body = req.body || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        const updated = sessions.map(s => s.id === id ? { ...s, isPinned: body.isPinned } : s);
        await kvSet(key, updated);
        return reply.send({ success: true, id });
    };
    const deleteAiSessionHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        await kvSet(key, sessions.filter(s => s.id !== id));
        return reply.send({ success: true, id });
    };
    const deleteAiSessionMessagesHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const key = `ai_sessions_${userId}`;
        const sessions = await kvGet(key, []);
        const updated = sessions.map(s => s.id === id ? { ...s, messages: [] } : s);
        await kvSet(key, updated);
        return reply.send({ success: true, id });
    };

    // --- GAMIFICATION QUESTS SYSTEM (F2P Dew Economy) ---
    const INITIAL_QUESTS = [];

    const getQuestsHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const deletedIds = await kvGet('community_quests_deleted_ids', []);
        const rawList = await kvGet('community_quests_list', []);
        const questList = rawList.filter((q) => !deletedIds.includes(q.id));
        if (questList.length !== rawList.length) {
            await kvSet('community_quests_list', questList);
        }
        const userQuestsState = await kvGet(`community_quests_user_${userId}`, {});

        const quests = questList.map((q) => {
            const state = userQuestsState[q.id] || {};
            const status = state.status || 'available';
            const progress = state.progress || 0;
            return {
                ...q,
                status,
                progress,
                acceptedAt: state.acceptedAt || null,
                claimedAt: state.claimedAt || null,
            };
        });
        return reply.send(quests);
    };

    const createQuestHandler = async (req, reply) => {
        const body = req.body || {};
        const newQuest = {
            id: body.id || `quest_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            title: body.title || 'Misi Komunitas Baru',
            subtitle: body.subtitle || 'Selesaikan misi untuk mendapatkan Dew gratis.',
            category: body.category || 'activity',
            promoter: body.promoter || 'Anticeil Community',
            coverUrl: body.coverUrl || 'https://images.unsplash.com/photo-1574717024653-61fd2cf4d44d?w=800&auto=format&fit=crop&q=80',
            badge: body.badge || 'Misi Baru',
            rewardDew: Number(body.rewardDew) || 200,
            rewardIcon: '💧',
            target: Number(body.target) || 1,
            unit: body.unit || 'kali',
            actionLabel: body.actionLabel || 'Luncurkan',
            appId: body.appId || 'chat',
            endsAt: body.endsAt || '2026-12-31T23:59:59Z',
            status: 'available',
            progress: 0,
            createdAt: new Date().toISOString(),
        };

        const deletedIds = await kvGet('community_quests_deleted_ids', []);
        if (deletedIds.includes(newQuest.id)) {
            await kvSet('community_quests_deleted_ids', deletedIds.filter((d) => d !== newQuest.id));
        }

        const currentList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const updated = [newQuest, ...currentList.filter((q) => q.id !== newQuest.id && !deletedIds.includes(q.id))];
        await kvSet('community_quests_list', updated);

        return reply.send({
            success: true,
            message: `Quest "${newQuest.title}" berhasil ditambahkan! 🎯`,
            quest: newQuest,
            quests: updated,
        });
    };

    const updateQuestHandler = async (req, reply) => {
        const { id } = req.params || {};
        const body = req.body || {};
        const currentList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const index = currentList.findIndex((q) => q.id === id);

        if (index === -1) {
            return reply.send({ success: false, message: 'Quest tidak ditemukan.' });
        }

        const updatedQuest = {
            ...currentList[index],
            ...body,
            id,
            rewardDew: body.rewardDew !== undefined ? Number(body.rewardDew) : currentList[index].rewardDew,
            target: body.target !== undefined ? Number(body.target) : currentList[index].target,
        };
        currentList[index] = updatedQuest;
        await kvSet('community_quests_list', currentList);

        return reply.send({
            success: true,
            message: `Quest "${updatedQuest.title}" berhasil diperbarui! ✨`,
            quest: updatedQuest,
        });
    };

    const deleteQuestHandler = async (req, reply) => {
        const { id } = req.params || {};
        const deletedIds = await kvGet('community_quests_deleted_ids', []);
        if (!deletedIds.includes(id)) {
            deletedIds.push(id);
            await kvSet('community_quests_deleted_ids', deletedIds);
        }

        const currentList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const updated = currentList.filter((q) => q.id !== id && !deletedIds.includes(q.id));
        await kvSet('community_quests_list', updated);

        return reply.send({
            success: true,
            message: 'Quest berhasil dihapus dari daftar!',
            deletedId: id,
            quests: updated,
        });
    };

    const acceptQuestHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { questId } = req.body || {};

        const questList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const target = questList.find((q) => q.id === questId);
        if (!target) {
            return reply.send({ success: false, message: 'Quest tidak ditemukan.' });
        }

        const stateKey = `community_quests_user_${userId}`;
        const userQuestsState = await kvGet(stateKey, {});
        const existing = userQuestsState[questId] || {};

        if (existing.status === 'claimed') {
            return reply.send({ success: false, message: 'Quest ini sudah Anda klaim sebelumnya.' });
        }

        userQuestsState[questId] = {
            ...existing,
            status: existing.status === 'completed' ? 'completed' : 'in_progress',
            progress: existing.progress || 0,
            acceptedAt: existing.acceptedAt || new Date().toISOString(),
        };

        await kvSet(stateKey, userQuestsState);
        return reply.send({
            success: true,
            message: `Quest "${target.title}" berhasil diterima! Selesaikan untuk mendapatkan ${target.rewardDew} Dew. 🎯`,
            quest: { ...target, ...userQuestsState[questId] },
        });
    };

    const progressQuestHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { questId, amount = 1 } = req.body || {};

        const questList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const target = questList.find((q) => q.id === questId);
        if (!target) {
            return reply.send({ success: false, message: 'Quest tidak ditemukan.' });
        }

        const stateKey = `community_quests_user_${userId}`;
        const userQuestsState = await kvGet(stateKey, {});
        const existing = userQuestsState[questId] || { status: 'in_progress', progress: 0 };

        if (existing.status === 'claimed') {
            return reply.send({ success: false, message: 'Quest ini sudah diklaim.' });
        }

        const newProgress = Math.min(target.target, (existing.progress || 0) + Number(amount));
        const newStatus = newProgress >= target.target ? 'completed' : 'in_progress';

        userQuestsState[questId] = {
            ...existing,
            status: newStatus,
            progress: newProgress,
            completedAt: newStatus === 'completed' ? (existing.completedAt || new Date().toISOString()) : null,
        };

        await kvSet(stateKey, userQuestsState);
        return reply.send({
            success: true,
            message: newStatus === 'completed' ? `Selamat! Quest "${target.title}" telah selesai! Klaim Dew sekarang. 🎉` : `Progress quest "${target.title}" diperbarui.`,
            quest: { ...target, ...userQuestsState[questId] },
        });
    };

    const claimQuestHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const { questId } = req.body || {};

        const questList = await kvGet('community_quests_list', INITIAL_QUESTS);
        const target = questList.find((q) => q.id === questId);
        if (!target) {
            return reply.send({ success: false, message: 'Quest tidak ditemukan.' });
        }

        const stateKey = `community_quests_user_${userId}`;
        const userQuestsState = await kvGet(stateKey, {});
        const existing = userQuestsState[questId] || {};

        if (existing.status === 'claimed') {
            return reply.send({ success: false, message: 'Hadiah quest ini sudah pernah diklaim.' });
        }

        // Set claimed
        userQuestsState[questId] = {
            ...existing,
            status: 'claimed',
            progress: target.target,
            claimedAt: new Date().toISOString(),
        };
        await kvSet(stateKey, userQuestsState);

        // Increase User Dew Balance
        const balanceKey = `community_shop_balance_${userId}`;
        const rawBal = await kvGet(balanceKey, { dew: 0, currencyCode: 'IDR' });
        let currentDew = typeof rawBal.dew === 'number' ? rawBal.dew : (typeof rawBal.orbs === 'number' ? rawBal.orbs : 0);
        if (currentDew === 1500) {
            const claimed = await kvGet(`community_quests_claimed_${userId}`, []);
            if (!claimed || claimed.length === 0) currentDew = 0;
        }
        const newDew = currentDew + target.rewardDew;
        const newBalance = {
            dew: newDew,
            orbs: newDew,
            currencyCode: rawBal.currencyCode || 'IDR',
        };
        await kvSet(balanceKey, newBalance);

        // Save into claimed history
        const claimedKey = `community_quests_claimed_${userId}`;
        const claimedHistory = await kvGet(claimedKey, []);
        const claimedRecord = {
            ...target,
            claimedAt: new Date().toISOString(),
        };
        await kvSet(claimedKey, [claimedRecord, ...claimedHistory.filter((c) => c.id !== questId)]);

        return reply.send({
            success: true,
            message: `Selamat! Anda berhasil mengklaim +${target.rewardDew} Dew dari quest "${target.title}"! 💧🎉`,
            rewardDew: target.rewardDew,
            newBalance,
            quest: { ...target, ...userQuestsState[questId] },
        });
    };

    const getClaimedQuestsHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        const list = await kvGet(`community_quests_claimed_${userId}`, []);
        return reply.send(list);
    };

    // --- REGISTER ROUTE ALIASES (Supports /v1/community/*, /v1/messages/*, and /v1/colony/*) ---
    const routePrefixes = ['/v1/community', '/v1/messages', '/v1/colony', '/api/v1/community', '/api/v1/messages', '/api/v1/colony'];
    for (const prefix of routePrefixes) {
        // Zero-Quota YouTube Search & Trending
        app.get(`${prefix}/youtube/search`, getYouTubeSearchHandler);

        // Channels
        app.get(`${prefix}/channels`, getChannelsHandler);
        app.post(`${prefix}/channels`, createChannelHandler);
        app.put(`${prefix}/channels/:id`, updateChannelHandler);
        app.delete(`${prefix}/channels/:id`, deleteChannelHandler);
        app.post(`${prefix}/channels/:channelId/livekit-token`, async (req, reply) => {
            const url = (process.env.LIVEKIT_URL || '').trim();
            const apiKey = (process.env.LIVEKIT_API_KEY || '').trim();
            const apiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();
            if (!url || !apiKey || !apiSecret) {
                return reply.send({ configured: false, url: '', token: '', roomName: '' });
            }
            const jwtLib = require('jsonwebtoken');
            const { channelId } = req.params || {};
            const body = req.body || {};
            const reqUserId = getReqUserId(req);
            const identity = String((reqUserId && reqUserId !== 'default-user' ? reqUserId : body.userId) || `guest_${Date.now()}`);
            const userName = String(body.userName || 'Anticeil Member');
            const isStageAudience = body.channelType === 'stage' && body.isSpeaker === false;
            const roomName = `colony_${channelId}`;
            const now = Math.floor(Date.now() / 1000);
            const token = jwtLib.sign(
                {
                    iss: apiKey,
                    sub: identity,
                    nbf: now - 5,
                    exp: now + 6 * 3600,
                    name: userName,
                    metadata: JSON.stringify({ userId: identity, userName, userAvatar: body.userAvatar }),
                    video: {
                        roomJoin: true,
                        room: roomName,
                        canPublish: !isStageAudience,
                        canSubscribe: true,
                        canPublishData: true,
                    },
                },
                apiSecret,
                { algorithm: 'HS256' }
            );
            return reply.send({ configured: true, url, token, roomName });
        });
        app.get(`${prefix}/channels/:channelId/permissions`, getChannelPermissionsHandler);
        app.put(`${prefix}/channels/:channelId/permissions/:targetId`, updateChannelPermissionHandler);
        app.delete(`${prefix}/channels/:channelId/permissions/:targetId`, deleteChannelPermissionHandler);

        // Threads (For Forum Channels)
        app.get(`${prefix}/channels/:channelId/threads`, getThreadsHandler);
        app.post(`${prefix}/channels/:channelId/threads`, createThreadHandler);
        app.get(`${prefix}/threads/:threadId/messages`, getThreadMessagesHandler);
        app.post(`${prefix}/threads/:threadId/messages`, sendThreadMessageHandler);

        // Messages
        app.get(`${prefix}/channels/:channelId/messages`, getMessagesHandler);
        app.post(`${prefix}/channels/:channelId/messages`, createMessageHandler);
        app.delete(`${prefix}/channels/:channelId/messages`, clearDmHistoryHandler);
        app.post(`${prefix}/channels/:channelId/read`, markChannelReadHandler);
        app.delete(`${prefix}/messages/:id`, deleteMessageHandler);
        app.post(`${prefix}/messages/:id/reactions`, toggleReactionHandler);

        // Channel Notifications & Pins
        app.get(`${prefix}/channels/:channelId/notifications`, getChannelNotificationsHandler);
        app.put(`${prefix}/channels/:channelId/notifications`, updateChannelNotificationsHandler);
        app.get(`${prefix}/channels/:channelId/pins`, getPinsHandler);
        app.post(`${prefix}/channels/:channelId/pins`, togglePinHandler);
        app.delete(`${prefix}/channels/:channelId/pins/:messageId`, togglePinHandler);
        app.post(`${prefix}/messages/:id/pin`, togglePinHandler);
        app.post(`${prefix}/messages/:id/claim-gift`, claimGiftHandler);

        // Members & User Search
        app.get(`${prefix}/members`, getMembersHandler);
        app.get(`${prefix}/users/search`, searchUsersHandler);

        // Hub Stickers, Emojis, & Sounds
        app.get(`${prefix}/hubs/:hubId/stickers`, getHubStickersHandler);
        app.post(`${prefix}/hubs/:hubId/stickers`, createHubStickerHandler);
        app.delete(`${prefix}/hubs/:hubId/stickers/:stickerId`, deleteHubStickerHandler);
        app.get(`${prefix}/hubs/:hubId/emojis`, getHubEmojisHandler);
        app.post(`${prefix}/hubs/:hubId/emojis`, createHubEmojiHandler);
        app.delete(`${prefix}/hubs/:hubId/emojis/:emojiId`, deleteHubEmojiHandler);
        app.get(`${prefix}/hubs/:hubId/sounds`, getHubSoundsHandler);
        app.post(`${prefix}/hubs/:hubId/sounds`, createHubSoundHandler);
        app.delete(`${prefix}/hubs/:hubId/sounds/:soundId`, deleteHubSoundHandler);
        app.post(`${prefix}/hubs/:hubId/sounds/:soundId/play`, playHubSoundHandler);
        app.post(`${prefix}/hubs/:hubId/soundboard/play`, playHubSoundHandler);

        // GIFs Live Search & Trending
        app.get(`${prefix}/gifs/search`, searchGifsHandler);
        app.get(`${prefix}/gifs/trending`, searchGifsHandler);

        // Hubs (Servers) & Server Features
        app.get(`${prefix}/hubs`, getHubsHandler);
        app.post(`${prefix}/hubs`, createHubHandler);
        app.put(`${prefix}/hubs/:id`, updateHubHandler);
        app.delete(`${prefix}/hubs/:id`, deleteHubHandler);
        app.post(`${prefix}/hubs/:id/leave`, leaveHubHandler);
        app.post(`${prefix}/hubs/:id/boost`, boostHubHandler);

        // Hub Members, Roles, Invites, Bans, Audit Log, Stats
        app.put(`${prefix}/hubs/:hubId/members/:userId/role`, updateMemberRoleHandler);
        app.delete(`${prefix}/hubs/:hubId/members/:userId`, kickMemberHandler);
        app.get(`${prefix}/hubs/:hubId/roles`, getRolesHandler);
        app.post(`${prefix}/hubs/:hubId/roles`, createRoleHandler);
        app.put(`${prefix}/hubs/:hubId/roles/:roleId`, updateRoleHandler);
        app.delete(`${prefix}/hubs/:hubId/roles/:roleId`, deleteRoleHandler);
        app.get(`${prefix}/hubs/:hubId/invites`, getInvitesHandler);
        app.post(`${prefix}/hubs/:hubId/invites`, createInviteHandler);
        app.delete(`${prefix}/hubs/:hubId/invites/:inviteId`, deleteInviteHandler);
        app.get(`${prefix}/hubs/:hubId/bans`, getBansHandler);
        app.post(`${prefix}/hubs/:hubId/bans`, createBanHandler);
        app.delete(`${prefix}/hubs/:hubId/bans/:userId`, deleteBanHandler);
        app.get(`${prefix}/hubs/:hubId/audit-log`, getAuditLogHandler);
        app.get(`${prefix}/hubs/:hubId/audit-logs`, getAuditLogHandler);
        app.get(`${prefix}/hubs/:hubId/stats`, getStatsHandler);
        app.get(`${prefix}/hubs/:hubId/insights`, getInsightsHandler);

        // Friends & Requests
        app.get(`${prefix}/friends`, getFriendsHandler);
        app.get(`${prefix}/friends/requests`, getFriendRequestsHandler);
        app.post(`${prefix}/friends/request`, sendFriendRequestHandler);
        app.post(`${prefix}/friends/request/:id/accept`, acceptFriendRequestHandler);
        app.post(`${prefix}/friends/request/:id/ignore`, ignoreFriendRequestHandler);
        app.delete(`${prefix}/friends/:friendId`, deleteFriendHandler);
        app.get(`${prefix}/users/blocked`, getBlockedUsersHandler);
        app.post(`${prefix}/users/block`, blockUserHandler);
        app.delete(`${prefix}/users/block/:targetUserId`, unblockUserHandler);

        // Server Invitations (Fullstack database pending server invites)
        app.get(`${prefix}/server-invitations`, getServerInvitationsHandler);
        app.post(`${prefix}/hubs/:hubId/invite-user`, inviteUserToHubHandler);
        app.post(`${prefix}/server-invitations/:id/accept`, acceptServerInvitationHandler);
        app.post(`${prefix}/server-invitations/:id/reject`, rejectServerInvitationHandler);

        // Message Requests
        app.get(`${prefix}/message-requests`, getMessageRequestsHandler);
        app.post(`${prefix}/message-requests`, createMessageRequestHandler);
        app.post(`${prefix}/message-requests/:id/accept`, acceptMessageRequestHandler);
        app.post(`${prefix}/message-requests/:id/ignore`, ignoreMessageRequestHandler);
        app.post(`${prefix}/message-requests/:id/spam`, spamMessageRequestHandler);

        // ── 100% Unified Colony API Endpoints ─────────────────────────────────
        app.get(`${prefix}/colonies`, getHubsHandler);
        app.post(`${prefix}/colonies`, createHubHandler);
        app.post(`${prefix}/colonies/join`, joinColonyHandler);
        app.post(`${prefix}/colonies/reset-all`, resetAllColoniesHandler);
        app.get(`${prefix}/colonies/:hubId/members`, getColonyMembersHandler);
        app.put(`${prefix}/colonies/:id`, updateHubHandler);
        app.delete(`${prefix}/colonies/:id`, deleteHubHandler);
        app.post(`${prefix}/colonies/:id/leave`, leaveHubHandler);
        app.post(`${prefix}/colonies/:id/boost`, boostHubHandler);
        app.get(`${prefix}/colonies/:hubId/stickers`, getHubStickersHandler);
        app.post(`${prefix}/colonies/:hubId/stickers`, createHubStickerHandler);
        app.delete(`${prefix}/colonies/:hubId/stickers/:stickerId`, deleteHubStickerHandler);
        app.get(`${prefix}/colonies/:hubId/emojis`, getHubEmojisHandler);
        app.post(`${prefix}/colonies/:hubId/emojis`, createHubEmojiHandler);
        app.delete(`${prefix}/colonies/:hubId/emojis/:emojiId`, deleteHubEmojiHandler);
        app.get(`${prefix}/colonies/:hubId/sounds`, getHubSoundsHandler);
        app.post(`${prefix}/colonies/:hubId/sounds`, createHubSoundHandler);
        app.delete(`${prefix}/colonies/:hubId/sounds/:soundId`, deleteHubSoundHandler);
        app.post(`${prefix}/colonies/:hubId/sounds/:soundId/play`, playHubSoundHandler);
        app.post(`${prefix}/colonies/:hubId/soundboard/play`, playHubSoundHandler);
        app.put(`${prefix}/colonies/:hubId/members/:userId/role`, updateMemberRoleHandler);
        app.delete(`${prefix}/colonies/:hubId/members/:userId`, kickMemberHandler);
        app.get(`${prefix}/colonies/:hubId/roles`, getRolesHandler);
        app.post(`${prefix}/colonies/:hubId/roles`, createRoleHandler);
        app.put(`${prefix}/colonies/:hubId/roles/:roleId`, updateRoleHandler);
        app.delete(`${prefix}/colonies/:hubId/roles/:roleId`, deleteRoleHandler);
        app.get(`${prefix}/colonies/:hubId/invites`, getInvitesHandler);
        app.post(`${prefix}/colonies/:hubId/invites`, createInviteHandler);
        app.delete(`${prefix}/colonies/:hubId/invites/:inviteId`, deleteInviteHandler);
        app.get(`${prefix}/colonies/:hubId/bans`, getBansHandler);
        app.post(`${prefix}/colonies/:hubId/bans`, createBanHandler);
        app.delete(`${prefix}/colonies/:hubId/bans/:userId`, deleteBanHandler);
        app.get(`${prefix}/colonies/:hubId/audit-log`, getAuditLogHandler);
        app.get(`${prefix}/colonies/:hubId/audit-logs`, getAuditLogHandler);
        app.get(`${prefix}/colonies/:hubId/stats`, getStatsHandler);
        app.get(`${prefix}/colonies/:hubId/insights`, getInsightsHandler);
        app.get(`${prefix}/colonies/discover`, getDiscoverColoniesHandler);
        app.get(`${prefix}/hubs/discover`, getDiscoverColoniesHandler);
        app.get(`${prefix}/colonies/:colonyId/webhooks`, getColonyWebhooksHandler);
        app.post(`${prefix}/colonies/:colonyId/webhooks`, createColonyWebhookHandler);
        app.delete(`${prefix}/colonies/:colonyId/webhooks/:webhookId`, deleteColonyWebhookHandler);
        app.get(`${prefix}/hubs/:colonyId/webhooks`, getColonyWebhooksHandler);
        app.post(`${prefix}/hubs/:colonyId/webhooks`, createColonyWebhookHandler);
        app.delete(`${prefix}/hubs/:colonyId/webhooks/:webhookId`, deleteColonyWebhookHandler);
        app.get(`${prefix}/colonies/:hubId/onboarding`, getHubOnboardingHandler);
        app.put(`${prefix}/colonies/:hubId/onboarding`, updateHubOnboardingHandler);
        app.post(`${prefix}/colonies/:hubId/onboarding/complete`, completeHubOnboardingHandler);
        app.get(`${prefix}/hubs/:hubId/onboarding`, getHubOnboardingHandler);
        app.put(`${prefix}/hubs/:hubId/onboarding`, updateHubOnboardingHandler);
        app.post(`${prefix}/hubs/:hubId/onboarding/complete`, completeHubOnboardingHandler);
        app.get(`${prefix}/templates/:code`, getTemplateHandler);
        app.post(`${prefix}/templates/:code/use`, useTemplateHandler);
        app.post(`${prefix}/colonies/:hubId/template`, createOrSyncTemplateHandler);
        app.delete(`${prefix}/colonies/:hubId/template`, deleteTemplateHandler);
        app.post(`${prefix}/hubs/:hubId/template`, createOrSyncTemplateHandler);
        app.delete(`${prefix}/hubs/:hubId/template`, deleteTemplateHandler);
        app.get(`${prefix}/colonies/:hubId/safety`, getHubSafetyHandler);
        app.put(`${prefix}/colonies/:hubId/safety`, updateHubSafetyHandler);
        app.get(`${prefix}/colonies/:hubId/safety/incidents`, getHubSafetyIncidentsHandler);
        app.get(`${prefix}/hubs/:hubId/safety`, getHubSafetyHandler);
        app.put(`${prefix}/hubs/:hubId/safety`, updateHubSafetyHandler);
        app.get(`${prefix}/hubs/:hubId/safety/incidents`, getHubSafetyIncidentsHandler);
        app.get(`${prefix}/colonies/:hubId/tag`, getHubTagHandler);
        app.put(`${prefix}/colonies/:hubId/tag`, updateHubTagHandler);
        app.get(`${prefix}/hubs/:hubId/tag`, getHubTagHandler);
        app.put(`${prefix}/hubs/:hubId/tag`, updateHubTagHandler);
        app.get(`${prefix}/colonies/:hubId/access`, getHubAccessHandler);
        app.put(`${prefix}/colonies/:hubId/access`, updateHubAccessHandler);
        app.get(`${prefix}/hubs/:hubId/access`, getHubAccessHandler);
        app.put(`${prefix}/hubs/:hubId/access`, updateHubAccessHandler);
        app.get(`${prefix}/colonies/:hubId/applications`, getHubApplicationsHandler);
        app.post(`${prefix}/colonies/:hubId/applications`, createHubApplicationHandler);
        app.post(`${prefix}/colonies/:hubId/applications/:appId/approve`, approveHubApplicationHandler);
        app.post(`${prefix}/colonies/:hubId/applications/:appId/reject`, rejectHubApplicationHandler);
        app.get(`${prefix}/hubs/:hubId/applications`, getHubApplicationsHandler);
        app.post(`${prefix}/hubs/:hubId/applications`, createHubApplicationHandler);
        app.post(`${prefix}/hubs/:hubId/applications/:appId/approve`, approveHubApplicationHandler);
        app.post(`${prefix}/hubs/:hubId/applications/:appId/reject`, rejectHubApplicationHandler);
        app.get(`${prefix}/colony-invitations`, getServerInvitationsHandler);
        app.post(`${prefix}/colonies/:hubId/invite-user`, inviteUserToHubHandler);
        app.post(`${prefix}/colony-invitations/:id/accept`, acceptServerInvitationHandler);
        app.post(`${prefix}/colony-invitations/:id/reject`, rejectServerInvitationHandler);

        // Colony Apps & Bot Ecosystem
        app.get(`${prefix}/colonies/:hubId/apps`, getColonyAppsHandler);
        app.post(`${prefix}/colonies/:hubId/apps/:appId/install`, installColonyAppHandler);
        app.delete(`${prefix}/colonies/:hubId/apps/:appId`, uninstallColonyAppHandler);
        app.put(`${prefix}/colonies/:hubId/apps/:appId/permissions`, updateColonyAppPermissionsHandler);
        app.get(`${prefix}/hubs/:hubId/apps`, getColonyAppsHandler);
        app.post(`${prefix}/hubs/:hubId/apps/:appId/install`, installColonyAppHandler);
        app.delete(`${prefix}/hubs/:hubId/apps/:appId`, uninstallColonyAppHandler);
        app.put(`${prefix}/hubs/:hubId/apps/:appId/permissions`, updateColonyAppPermissionsHandler);

        // Notifications
        app.get(`${prefix}/notifications`, getNotificationsHandler);
        app.put(`${prefix}/notifications/:id/read`, markNotificationReadHandler);
        app.put(`${prefix}/notifications/read-all`, markAllNotificationsReadHandler);
        app.post(`${prefix}/notifications`, createNotificationHandler);

        // Calendar Events
        app.get(`${prefix}/calendar/events`, getCalendarEventsHandler);
        app.post(`${prefix}/calendar/events`, createCalendarEventHandler);
        app.put(`${prefix}/calendar/events/:id`, updateCalendarEventHandler);
        app.delete(`${prefix}/calendar/events/:id`, deleteCalendarEventHandler);

        // Assignments (Kanban tasks)
        app.get(`${prefix}/assignments`, getAssignmentsHandler);
        app.post(`${prefix}/assignments`, createAssignmentHandler);
        app.put(`${prefix}/assignments/:id`, updateAssignmentHandler);
        app.delete(`${prefix}/assignments/:id`, deleteAssignmentHandler);

        // Call Logs
        app.get(`${prefix}/calls/logs`, getCallLogsHandler);
        app.post(`${prefix}/calls/logs`, createCallLogHandler);
        app.delete(`${prefix}/calls/logs/:id`, deleteCallLogHandler);

        // Voice/Video Call Room Info
        app.get(`${prefix}/channels/:channelId/call`, async (req, reply) => {
            const { channelId } = req.params;
            const room = activeCallRooms[channelId] || [];
            return {
                channelId,
                active: room.length > 0,
                participantCount: room.length,
                participants: room.map(p => ({
                    userId: p.userId,
                    userName: p.userName,
                    userAvatar: p.userAvatar,
                    hasVideo: p.hasVideo,
                    hasAudio: p.hasAudio,
                    isScreenSharing: p.isScreenSharing
                }))
            };
        });

        // Bot Webhook Ingestion
        app.get(`${prefix}/webhook`, webhookDocHandler);
        app.post(`${prefix}/webhook`, botWebhookHandler);
        app.post(`${prefix}/bot/message`, botWebhookHandler);
        app.post(`${prefix}/bot`, botWebhookHandler);

        // Shop Endpoints (Fullstack Database & Cosmetics)
        app.get(`${prefix}/shop/items`, getShopItemsHandler);
        app.post(`${prefix}/shop/items`, createShopItemHandler);
        app.delete(`${prefix}/shop/items/:itemId`, deleteShopItemHandler);
        app.get(`${prefix}/shop/featured`, getShopFeaturedHandler);
        app.post(`${prefix}/shop/featured`, updateShopFeaturedHandler);
        app.get(`${prefix}/shop/balance`, getShopBalanceHandler);
        app.post(`${prefix}/shop/topup`, topupShopBalanceHandler);
        app.post(`${prefix}/shop/purchase`, purchaseShopItemHandler);
        app.get(`${prefix}/shop/inventory`, getShopInventoryHandler);
        app.get(`${prefix}/shop/wishlist`, getShopWishlistHandler);
        app.post(`${prefix}/shop/wishlist/:itemId`, toggleShopWishlistHandler);
        app.post(`${prefix}/shop/equip`, equipShopItemHandler);

        // Colony Categories
        app.get(`${prefix}/colony/categories`, getColonyCategoriesHandler);
        app.post(`${prefix}/colony/categories`, createColonyCategoryHandler);
        app.put(`${prefix}/colony/categories/:id`, updateColonyCategoryHandler);
        app.delete(`${prefix}/colony/categories/:id`, deleteColonyCategoryHandler);
        app.get(`${prefix}/categories`, getColonyCategoriesHandler);
        app.post(`${prefix}/categories`, createColonyCategoryHandler);
        app.put(`${prefix}/categories/:id`, updateColonyCategoryHandler);
        app.delete(`${prefix}/categories/:id`, deleteColonyCategoryHandler);

        // Community Apps
        app.get(`${prefix}/apps`, getCommunityAppsHandler);
        app.post(`${prefix}/apps`, createCommunityAppHandler);
        app.put(`${prefix}/apps/:id`, updateCommunityAppHandler);
        app.delete(`${prefix}/apps/:id`, deleteCommunityAppHandler);

        // Quests
        app.get(`${prefix}/quests`, getQuestsHandler);
        app.post(`${prefix}/quests`, createQuestHandler);
        app.put(`${prefix}/quests/:id`, updateQuestHandler);
        app.delete(`${prefix}/quests/:id`, deleteQuestHandler);
        app.post(`${prefix}/quests/accept`, acceptQuestHandler);
        app.post(`${prefix}/quests/progress`, progressQuestHandler);
        app.post(`${prefix}/quests/claim`, claimQuestHandler);
        app.get(`${prefix}/quests/claimed`, getClaimedQuestsHandler);
    }

    // --- USER SESSIONS & 2FA HANDLERS ---
    const getUserSessionsHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const sessions = await kvGet(`user_sessions_${userId}`, [
            {
                id: 'sess_current',
                deviceName: 'Web Browser (Current)',
                deviceType: 'desktop',
                platform: 'web',
                browser: (req.headers && req.headers['user-agent']) ? String(req.headers['user-agent']).slice(0, 40) : 'Browser',
                os: 'Active Session',
                ipAddress: req.ip || '127.0.0.1',
                location: 'Indonesia',
                lastActive: 'Aktif Sekarang',
                isCurrent: true,
                createdAt: new Date().toISOString(),
            },
        ]);
        return reply.send(sessions);
    };
    const deleteUserSessionHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { id } = req.params || {};
        const key = `user_sessions_${userId}`;
        const current = await kvGet(key, []);
        await kvSet(key, current.filter(s => s.id !== id));
        return reply.send({ success: true });
    };
    const revokeOtherSessionsHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const key = `user_sessions_${userId}`;
        const current = await kvGet(key, []);
        await kvSet(key, current.filter(s => s.isCurrent));
        return reply.send({ success: true });
    };
    const getTwoFactorStatusHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const status = await kvGet(`user_2fa_status_${userId}`, {
            isEnabled: false,
            enabledAt: null,
            hasBackupCodes: false,
            backupCodesRemaining: 0,
        });
        return reply.send(status);
    };
    const enableTwoFactorHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const state = {
            isEnabled: true,
            enabledAt: new Date().toISOString(),
            hasBackupCodes: true,
            backupCodesRemaining: 10,
        };
        await kvSet(`user_2fa_status_${userId}`, state);
        return reply.send({ success: true, ...state });
    };
    const disableTwoFactorHandler = async (req, reply) => {
        const userId = req.principal?.id || (req.user && req.user.id) || 'me';
        const state = {
            isEnabled: false,
            enabledAt: null,
            hasBackupCodes: false,
            backupCodesRemaining: 0,
        };
        await kvSet(`user_2fa_status_${userId}`, state);
        return reply.send({ success: true, ...state });
    };
    const regenerateBackupCodesHandler = async (_req, reply) => {
        const backupCodes = Array.from({ length: 10 }, () =>
            Math.random().toString(36).slice(2, 6).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase()
        );
        return reply.send({ success: true, backupCodes });
    };

    async function loadUserConnectors(userId) {
        const key = `community_connectors_${userId}`;
        const list = await kvGet(key, null);
        if (Array.isArray(list)) return list;
        const legacy = await kvGet(`community_connections_${userId}`, []);
        if (Array.isArray(legacy) && legacy.length > 0) {
            await kvSet(key, legacy);
            return legacy;
        }
        return [];
    }

    const getConnectorsHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user') return reply.send([]);
        const list = await loadUserConnectors(userId);
        return reply.send(Array.isArray(list) ? list : []);
    };
    const createConnectorHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user') {
            return reply.status(401).send({ message: 'Silakan masuk terlebih dahulu.' });
        }
        const body = req.body || {};
        const platformId = String(body.platformId || '').trim().toLowerCase();
        const rawHandle = String(body.accountName || '').trim().replace(/^@/, '');
        if (!platformId || !rawHandle) {
            return reply.status(400).send({ message: 'Platform dan username wajib diisi.' });
        }
        let verifiedConn = null;
        if (platformId === 'github') {
            const ghRes = await fetch(`https://api.github.com/users/${encodeURIComponent(rawHandle)}`, {
                headers: { 'User-Agent': 'Anticeil-App', Accept: 'application/vnd.github+json' },
            });
            if (!ghRes.ok) {
                return reply.status(400).send({ message: `Akun GitHub "@${rawHandle}" tidak ditemukan.` });
            }
            const gh = await ghRes.json();
            verifiedConn = {
                platformId: 'github',
                platformName: 'GitHub',
                icon: 'github',
                accountName: gh.login || rawHandle,
                displayName: gh.name || gh.login || rawHandle,
                profileUrl: gh.html_url || `https://github.com/${gh.login || rawHandle}`,
                avatarUrl: gh.avatar_url || null,
                bio: gh.bio || null,
                publicRepos: typeof gh.public_repos === 'number' ? gh.public_repos : undefined,
            };
        } else if (platformId === 'bluesky') {
            const actor = rawHandle.includes('.') ? rawHandle : `${rawHandle}.bsky.social`;
            const bskyRes = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`);
            if (!bskyRes.ok) {
                return reply.status(400).send({ message: `Akun Bluesky "${actor}" tidak ditemukan.` });
            }
            const bsky = await bskyRes.json();
            verifiedConn = {
                platformId: 'bluesky',
                platformName: 'Bluesky',
                icon: 'bluesky',
                accountName: bsky.handle || actor,
                displayName: bsky.displayName || bsky.handle || actor,
                profileUrl: `https://bsky.app/profile/${bsky.handle || actor}`,
                avatarUrl: bsky.avatar || null,
                bio: bsky.description || null,
            };
        } else {
            return reply.status(400).send({ message: 'Hanya platform terverifikasi (GitHub & Bluesky) yang didukung saat ini.' });
        }

        const key = `community_connectors_${userId}`;
        const list = await loadUserConnectors(userId);
        const newConn = {
            id: `conn_${platformId}_${Date.now()}`,
            ...verifiedConn,
            displayOnProfile: body.displayOnProfile !== false,
            displayStatus: body.displayStatus !== false,
            verified: true,
            connectedAt: new Date().toISOString(),
        };
        const updated = [
            newConn,
            ...(Array.isArray(list) ? list : []).filter(
                c => !(c.platformId === platformId && String(c.accountName || '').toLowerCase() === String(newConn.accountName).toLowerCase())
            ),
        ];
        await kvSet(key, updated);
        return reply.send(newConn);
    };
    const updateConnectorHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user') return reply.status(401).send({ message: 'Silakan masuk terlebih dahulu.' });
        const { id } = req.params || {};
        const key = `community_connectors_${userId}`;
        const list = await loadUserConnectors(userId);
        const body = req.body || {};
        const updated = (Array.isArray(list) ? list : []).map(c => (c.id === id ? { ...c, ...body } : c));
        await kvSet(key, updated);
        return reply.send({ success: true, connection: updated.find(c => c.id === id) || null });
    };
    const deleteConnectorHandler = async (req, reply) => {
        const userId = getReqUserId(req);
        if (!userId || userId === 'default-user') return reply.status(401).send({ message: 'Silakan masuk terlebih dahulu.' });
        const { id } = req.params || {};
        const key = `community_connectors_${userId}`;
        const list = await loadUserConnectors(userId);
        await kvSet(key, (Array.isArray(list) ? list : []).filter(c => c.id !== id));
        return reply.send({ success: true });
    };

    // Direct Global Route Aliases for AI Command Center, Colony Categories, and Apps
    const directPrefixes = ['', '/api'];
    for (const dp of directPrefixes) {
        app.get(`${dp}/v1/colony/categories`, getColonyCategoriesHandler);
        app.post(`${dp}/v1/colony/categories`, createColonyCategoryHandler);
        app.put(`${dp}/v1/colony/categories/:id`, updateColonyCategoryHandler);
        app.delete(`${dp}/v1/colony/categories/:id`, deleteColonyCategoryHandler);

        app.get(`${dp}/v1/community/apps`, getCommunityAppsHandler);
        app.post(`${dp}/v1/community/apps`, createCommunityAppHandler);
        app.put(`${dp}/v1/community/apps/:id`, updateCommunityAppHandler);
        app.delete(`${dp}/v1/community/apps/:id`, deleteCommunityAppHandler);
        app.get(`${dp}/v1/community/my-webhooks`, getMyColonyWebhooksHandler);
        app.get(`${dp}/v1/webhooks/mine`, getMyColonyWebhooksHandler);
        app.get(`${dp}/v1/community/users/:targetUserId/mutual-colonies`, getMutualColoniesHandler);
        app.get(`${dp}/v1/community/friends/pinned`, getPinnedFriendsHandler);
        app.post(`${dp}/v1/community/friends/:friendId/pin`, togglePinFriendHandler);

        app.get(`${dp}/v1/community/chat-prefs`, getChatPrefsHandler);
        app.put(`${dp}/v1/community/chat-prefs/action`, updateChatPrefsActionHandler);
        app.post(`${dp}/v1/community/chat-lists`, createChatListHandler);
        app.put(`${dp}/v1/community/chat-lists/:listId`, updateChatListHandler);
        app.delete(`${dp}/v1/community/chat-lists/:listId`, deleteChatListHandler);

        app.get(`${dp}/v1/community/connectors`, getConnectorsHandler);
        app.post(`${dp}/v1/community/connectors`, createConnectorHandler);
        app.put(`${dp}/v1/community/connectors/:id`, updateConnectorHandler);
        app.delete(`${dp}/v1/community/connectors/:id`, deleteConnectorHandler);

        app.get(`${dp}/v1/community/connections`, getConnectorsHandler);
        app.post(`${dp}/v1/community/connections`, createConnectorHandler);
        app.put(`${dp}/v1/community/connections/:id`, updateConnectorHandler);
        app.delete(`${dp}/v1/community/connections/:id`, deleteConnectorHandler);

        app.get(`${dp}/v1/ai-command-center/sessions`, getAiSessionsHandler);
        app.post(`${dp}/v1/ai-command-center/sessions`, createAiSessionHandler);
        app.patch(`${dp}/v1/ai-command-center/sessions/:id`, updateAiSessionHandler);
        app.put(`${dp}/v1/ai-command-center/sessions/:id/messages`, updateAiSessionMessagesHandler);
        app.patch(`${dp}/v1/ai-command-center/sessions/:id/pin`, pinAiSessionHandler);
        app.delete(`${dp}/v1/ai-command-center/sessions/:id`, deleteAiSessionHandler);
        app.delete(`${dp}/v1/ai-command-center/sessions/:id/messages`, deleteAiSessionMessagesHandler);

        app.get(`${dp}/v1/atlas-agent/sessions`, getAiSessionsHandler);
        app.post(`${dp}/v1/atlas-agent/sessions`, createAiSessionHandler);
        app.patch(`${dp}/v1/atlas-agent/sessions/:id`, updateAiSessionHandler);
        app.put(`${dp}/v1/atlas-agent/sessions/:id/messages`, updateAiSessionMessagesHandler);
        app.patch(`${dp}/v1/atlas-agent/sessions/:id/pin`, pinAiSessionHandler);
        app.delete(`${dp}/v1/atlas-agent/sessions/:id`, deleteAiSessionHandler);
        app.delete(`${dp}/v1/atlas-agent/sessions/:id/messages`, deleteAiSessionMessagesHandler);

        app.post(`${dp}/v1/colony/sso/auto-join`, ssoAutoJoinHandler);

        app.get(`${dp}/v1/community/activities/catalog`, getActivitiesCatalogHandler);
        app.get(`${dp}/v1/community/activities/catalog/:id`, getActivityCatalogByIdHandler);
        app.post(`${dp}/v1/community/activities/catalog`, createActivityCatalogHandler);
        app.put(`${dp}/v1/community/activities/catalog/:id`, updateActivityCatalogHandler);
        app.delete(`${dp}/v1/community/activities/catalog/:id`, deleteActivityCatalogHandler);

        app.get(`${dp}/v1/community/quests`, getQuestsHandler);
        app.post(`${dp}/v1/community/quests`, createQuestHandler);
        app.put(`${dp}/v1/community/quests/:id`, updateQuestHandler);
        app.delete(`${dp}/v1/community/quests/:id`, deleteQuestHandler);
        app.post(`${dp}/v1/community/quests/accept`, acceptQuestHandler);
        app.post(`${dp}/v1/community/quests/progress`, progressQuestHandler);
        app.post(`${dp}/v1/community/quests/claim`, claimQuestHandler);
        app.get(`${dp}/v1/community/quests/claimed`, getClaimedQuestsHandler);

        app.get(`${dp}/v1/users/me/sessions`, getUserSessionsHandler);
        app.delete(`${dp}/v1/users/me/sessions/:id`, deleteUserSessionHandler);
        app.post(`${dp}/v1/users/me/sessions/revoke-others`, revokeOtherSessionsHandler);
        app.get(`${dp}/v1/users/me/2fa/status`, getTwoFactorStatusHandler);
        app.post(`${dp}/v1/users/me/2fa/enable`, enableTwoFactorHandler);
        app.post(`${dp}/v1/users/me/2fa/disable`, disableTwoFactorHandler);
        app.post(`${dp}/v1/users/me/2fa/backup-codes/regenerate`, regenerateBackupCodesHandler);
    }

    // --- USER PROFILE (Discord-style Edit Profile Customization) ---
    const getUserProfileHandler = async (req, reply) => {
        const ds = await getDb();
        const authUserId = getReqUserId(req);
        const requestedId = req.params?.userId;
        const targetUserId = (requestedId && requestedId !== 'me') ? requestedId : authUserId;
        if (ds && targetUserId) {
            try {
                let userAvatar = null;
                const uProfile = await getDbUserProfile(ds, targetUserId);
                if (uProfile && uProfile.avatar && !uProfile.avatar.includes('logo.')) {
                    userAvatar = uProfile.avatar;
                }
                const rows = await ds.query('SELECT * FROM anticeil_user_profiles WHERE user_id = $1 LIMIT 1', [targetUserId]);
                if (rows && rows.length > 0) {
                    const r = rows[0];
                    let widgets = typeof r.widgets === 'string' ? JSON.parse(r.widgets) : (r.widgets || {});
                    if (widgets && typeof widgets === 'object') {
                        // Purge any legacy dummy game data
                        if (widgets.favoriteGame && (widgets.favoriteGame.title === 'Neverness to Everness' || widgets.favoriteGame.title === 'Valorant')) {
                            delete widgets.favoriteGame;
                        }
                        if (Array.isArray(widgets.gamesILike)) {
                            widgets.gamesILike = widgets.gamesILike.filter(g => g !== 'Minecraft' && g !== 'Valorant' && g !== 'Neverness to Everness');
                        }
                        if (widgets.activity && typeof widgets.activity.title === 'string' && widgets.activity.title.toLowerCase().includes('neverness')) {
                            delete widgets.activity;
                        }
                        if (Array.isArray(widgets.wishlist)) {
                            widgets.wishlist = widgets.wishlist.filter(w => !String(w.title || '').toLowerCase().includes('neverness'));
                        }
                    }
                    const rawProfileAvatar = r.avatar_url;
                    const finalAvatar = (rawProfileAvatar && !rawProfileAvatar.includes('logo.')) ? rawProfileAvatar : userAvatar;
                    return reply.send({
                        bio: r.bio !== null && r.bio !== undefined ? r.bio : '',
                        pronouns: r.pronouns !== null && r.pronouns !== undefined ? r.pronouns : '',
                        bannerColor: r.banner_color || '#5c4d44',
                        bannerUrl: r.banner_url || null,
                        avatarUrl: finalAvatar,
                        statusThought: r.status_thought !== null && r.status_thought !== undefined ? r.status_thought : '',
                        widgets: widgets,
                        nameplate: widgets.nameplate || 'none',
                        profileFrame: widgets.profileFrame || 'none',
                        profileEffect: widgets.profileEffect || 'none',
                        theme: widgets.profileTheme || widgets.theme || 'teal',
                        displayNameStyle: widgets.displayNameStyle || 'default',
                        createdAt: r.created_at || null
                    });
                }
                if (userAvatar) {
                    return reply.send({
                        bio: '',
                        pronouns: '',
                        bannerColor: '#5c4d44',
                        bannerUrl: null,
                        avatarUrl: userAvatar,
                        statusThought: '',
                        widgets: { showActivity: true, showConnections: true },
                        nameplate: 'none',
                        profileFrame: 'none',
                        profileEffect: 'none',
                        theme: 'teal',
                        displayNameStyle: 'default'
                    });
                }
            } catch (e) {}
        }
        return reply.send({
            bio: '',
            pronouns: '',
            bannerColor: '#5c4d44',
            bannerUrl: null,
            avatarUrl: null,
            statusThought: '',
            widgets: { showActivity: true, showConnections: true },
            nameplate: 'none',
            profileFrame: 'none',
            profileEffect: 'none',
            theme: 'teal',
            displayNameStyle: 'default'
        });
    };

    const updateUserProfileHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = getReqUserId(req) || req.principal?.id || (req.user && req.user.id) || 'me';
        const { bio, pronouns, bannerColor, bannerUrl, avatarUrl, statusThought, widgets, nameplate, profileFrame, profileEffect, theme, displayNameStyle } = req.body || {};
        
        const bannerProvided = bannerUrl !== undefined;
        const avatarProvided = avatarUrl !== undefined;
        const bioProvided = bio !== undefined;
        const pronounsProvided = pronouns !== undefined;
        const bannerColorProvided = bannerColor !== undefined;
        const statusThoughtProvided = statusThought !== undefined;
        const widgetsProvided = widgets !== undefined;

        const mergedWidgets = typeof widgets === 'object' && widgets !== null ? { ...widgets } : {};
        if (nameplate) mergedWidgets.nameplate = nameplate;
        if (profileFrame) mergedWidgets.profileFrame = profileFrame;
        if (profileEffect) mergedWidgets.profileEffect = profileEffect;
        if (theme) mergedWidgets.profileTheme = theme;
        if (displayNameStyle) mergedWidgets.displayNameStyle = displayNameStyle;
        if (Array.isArray(mergedWidgets.wishlist)) {
            await kvSet(`community_shop_wishlist_${currentUserId}`, mergedWidgets.wishlist);
        }

        if (ds) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_user_profiles (user_id, bio, pronouns, banner_color, banner_url, avatar_url, status_thought, widgets, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
                    ON CONFLICT (user_id) DO UPDATE SET
                        bio = CASE WHEN $11 = true THEN $2 ELSE anticeil_user_profiles.bio END,
                        pronouns = CASE WHEN $12 = true THEN $3 ELSE anticeil_user_profiles.pronouns END,
                        banner_color = CASE WHEN $13 = true THEN $4 ELSE anticeil_user_profiles.banner_color END,
                        banner_url = CASE WHEN $9 = true THEN $5 ELSE anticeil_user_profiles.banner_url END,
                        avatar_url = CASE WHEN $10 = true THEN $6 ELSE anticeil_user_profiles.avatar_url END,
                        status_thought = CASE WHEN $14 = true THEN $7 ELSE anticeil_user_profiles.status_thought END,
                        widgets = CASE WHEN $15 = true AND $8::jsonb IS NOT NULL THEN $8::jsonb ELSE anticeil_user_profiles.widgets END,
                        updated_at = NOW()
                `, [
                    currentUserId,
                    bio !== undefined ? bio : '',
                    pronouns !== undefined ? pronouns : '',
                    bannerColor || '#5c4d44',
                    bannerUrl || null,
                    avatarUrl || null,
                    statusThought !== undefined ? statusThought : '',
                    JSON.stringify(mergedWidgets),
                    bannerProvided,
                    avatarProvided,
                    bioProvided,
                    pronounsProvided,
                    bannerColorProvided,
                    statusThoughtProvided,
                    widgetsProvided
                ]);

                if (avatarUrl && currentUserId !== 'me') {
                    try {
                        await ds.query(`
                            UPDATE "user_identity"
                            SET "imageUrl" = $1
                            WHERE id = (SELECT "identityId" FROM "user" WHERE id = $2 LIMIT 1)
                        `, [avatarUrl, currentUserId]);
                    } catch (e) {}
                }
            } catch (e) {}
        }
        return getUserProfileHandler(req, reply);
    };

    app.get('/v1/users/me/profile', getUserProfileHandler);
    app.put('/v1/users/me/profile', updateUserProfileHandler);
    app.get('/v1/users/:userId/profile', getUserProfileHandler);
    app.put('/v1/users/:userId/profile', updateUserProfileHandler);

    // --- USER SETTINGS PERSISTENCE SYSTEM ---
    const DEFAULT_USER_SETTINGS = {
        privacy: {
            safeDirectMessaging: 'safe',
            allowDmsFromServerMembers: true,
            allowFriendRequestsFrom: {
                everyone: true,
                friendsOfFriends: true,
                serverMembers: true
            },
            useDataForImprovement: true,
            useDataForPersonalization: true
        },
        notifications: {
            enableDesktopNotifications: true,
            enableTaskbarFlashing: true,
            soundNewMessage: true,
            soundCurrentChannel: false,
            soundIncomingRing: true,
            disableAllSounds: false,
            enableUnreadBadges: true,
            emailCommunication: true,
            emailSocial: true,
            notifyReactions: 'all'
        },
        appearance: {
            theme: 'dark',
            accentColor: 'teal',
            chatFontScale: 'normal',
            messageDisplay: 'cozy'
        },
        voiceVideo: {
            inputVolume: 100,
            outputVolume: 100,
            noiseSuppression: true,
            echoCancellation: true
        },
        language: 'id',
        developer: {
            developerMode: false
        }
    };

    const getUserSettingsHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        if (ds) {
            try {
                const rows = await ds.query('SELECT settings FROM anticeil_user_settings WHERE user_id = $1 LIMIT 1', [currentUserId]);
                if (rows && rows.length > 0 && rows[0].settings) {
                    const saved = typeof rows[0].settings === 'string' ? JSON.parse(rows[0].settings) : rows[0].settings;
                    return reply.send({
                        ...DEFAULT_USER_SETTINGS,
                        ...saved,
                        privacy: { ...DEFAULT_USER_SETTINGS.privacy, ...(saved.privacy || {}) },
                        notifications: { ...DEFAULT_USER_SETTINGS.notifications, ...(saved.notifications || {}) },
                        appearance: { ...DEFAULT_USER_SETTINGS.appearance, ...(saved.appearance || {}) },
                        voiceVideo: { ...DEFAULT_USER_SETTINGS.voiceVideo, ...(saved.voiceVideo || {}) }
                    });
                }
            } catch (e) {}
        }
        return reply.send(DEFAULT_USER_SETTINGS);
    };

    const updateUserSettingsHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const incomingSettings = req.body || {};
        if (ds) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_user_settings (user_id, settings, updated_at)
                    VALUES ($1, $2::jsonb, NOW())
                    ON CONFLICT (user_id) DO UPDATE SET
                        settings = COALESCE(anticeil_user_settings.settings, '{}'::jsonb) || $2::jsonb,
                        updated_at = NOW()
                `, [currentUserId, JSON.stringify(incomingSettings)]);
            } catch (e) {}
        }
        return getUserSettingsHandler(req, reply);
    };

    app.get('/v1/users/me/settings', getUserSettingsHandler);
    app.put('/v1/users/me/settings', updateUserSettingsHandler);
    app.get('/v1/users/:userId/settings', getUserSettingsHandler);


    // Direct /v1/colonies role & member routes
    app.get('/v1/colonies/:hubId/roles', getRolesHandler);
    app.post('/v1/colonies/:hubId/roles', createRoleHandler);
    app.put('/v1/colonies/:hubId/roles/:roleId', updateRoleHandler);
    app.delete('/v1/colonies/:hubId/roles/:roleId', deleteRoleHandler);
    app.put('/v1/colonies/:hubId/members/:userId/role', updateMemberRoleHandler);
    app.get('/v1/colonies/:hubId/emojis', getHubEmojisHandler);
    app.post('/v1/colonies/:hubId/emojis', createHubEmojiHandler);
    app.delete('/v1/colonies/:hubId/emojis/:emojiId', deleteHubEmojiHandler);
    app.get('/v1/colonies/:hubId/stickers', getHubStickersHandler);
    app.post('/v1/colonies/:hubId/stickers', createHubStickerHandler);
    app.delete('/v1/colonies/:hubId/stickers/:stickerId', deleteHubStickerHandler);
    app.get('/v1/colonies/:hubId/sounds', getHubSoundsHandler);
    app.post('/v1/colonies/:hubId/sounds', createHubSoundHandler);
    app.delete('/v1/colonies/:hubId/sounds/:soundId', deleteHubSoundHandler);
    app.post('/v1/colonies/:hubId/sounds/:soundId/play', playHubSoundHandler);
    app.post('/v1/colonies/:hubId/soundboard/play', playHubSoundHandler);
    app.get('/v1/colonies/:hubId/bans', getBansHandler);
    app.post('/v1/colonies/:hubId/bans', createBanHandler);
    app.delete('/v1/colonies/:hubId/bans/:userId', deleteBanHandler);
    app.get('/v1/colonies/:hubId/audit-logs', getAuditLogHandler);
    app.get('/v1/colonies/:hubId/audit-log', getAuditLogHandler);
    app.get('/v1/channels/:channelId/permissions', getChannelPermissionsHandler);
    app.put('/v1/channels/:channelId/permissions/:targetId', updateChannelPermissionHandler);
    app.delete('/v1/channels/:channelId/permissions/:targetId', deleteChannelPermissionHandler);
    app.get('/v1/colonies/:hubId/onboarding', getHubOnboardingHandler);
    app.put('/v1/colonies/:hubId/onboarding', updateHubOnboardingHandler);
    app.post('/v1/colonies/:hubId/onboarding/complete', completeHubOnboardingHandler);
    app.get('/v1/hubs/:hubId/onboarding', getHubOnboardingHandler);
    app.put('/v1/hubs/:hubId/onboarding', updateHubOnboardingHandler);
    app.post('/v1/hubs/:hubId/onboarding/complete', completeHubOnboardingHandler);
    app.get('/v1/channels/:channelId/pins', getPinsHandler);
    app.post('/v1/channels/:channelId/pins', togglePinHandler);
    app.post('/v1/channels/:channelId/pins/:messageId', togglePinHandler);
    app.delete('/v1/channels/:channelId/pins/:messageId', togglePinHandler);
    app.post('/v1/messages/:id/pin', togglePinHandler);
    app.get('/v1/colonies/discover', getDiscoverColoniesHandler);
    app.get('/v1/hubs/discover', getDiscoverColoniesHandler);
    app.post('/v1/colonies/join', joinColonyHandler);
    app.post('/v1/colonies/reset-all', resetAllColoniesHandler);
    app.get('/v1/colonies/:hubId/members', getColonyMembersHandler);
    app.post('/v1/colonies/:hubId/template', createOrSyncTemplateHandler);
    app.delete('/v1/colonies/:hubId/template', deleteTemplateHandler);
    app.post('/v1/hubs/:hubId/template', createOrSyncTemplateHandler);
    app.delete('/v1/hubs/:hubId/template', deleteTemplateHandler);
    app.get('/v1/colonies/:hubId/insights', getInsightsHandler);
    app.get('/v1/hubs/:hubId/insights', getInsightsHandler);
    app.get('/v1/colonies/:hubId/stats', getStatsHandler);
    app.get('/v1/hubs/:hubId/stats', getStatsHandler);
    app.get('/v1/colonies/:hubId/safety', getHubSafetyHandler);
    app.put('/v1/colonies/:hubId/safety', updateHubSafetyHandler);
    app.get('/v1/hubs/:hubId/safety', getHubSafetyHandler);
    app.put('/v1/hubs/:hubId/safety', updateHubSafetyHandler);
    app.get('/v1/colonies/:hubId/tag', getHubTagHandler);
    app.put('/v1/colonies/:hubId/tag', updateHubTagHandler);
    app.get('/v1/hubs/:hubId/tag', getHubTagHandler);
    app.put('/v1/hubs/:hubId/tag', updateHubTagHandler);
    app.get('/v1/colonies/:hubId/access', getHubAccessHandler);
    app.put('/v1/colonies/:hubId/access', updateHubAccessHandler);
    app.get('/v1/hubs/:hubId/access', getHubAccessHandler);
    app.put('/v1/hubs/:hubId/access', updateHubAccessHandler);
    app.get('/v1/colonies/:hubId/applications', getHubApplicationsHandler);
    app.post('/v1/colonies/:hubId/applications', createHubApplicationHandler);
    app.post('/v1/colonies/:hubId/applications/:appId/approve', approveHubApplicationHandler);
    app.post('/v1/colonies/:hubId/applications/:appId/reject', rejectHubApplicationHandler);
    app.get('/v1/hubs/:hubId/applications', getHubApplicationsHandler);
    app.post('/v1/hubs/:hubId/applications', createHubApplicationHandler);
    app.post('/v1/hubs/:hubId/applications/:appId/approve', approveHubApplicationHandler);
    app.post('/v1/hubs/:hubId/applications/:appId/reject', rejectHubApplicationHandler);

    // --- MIDTRANS BILLING & USER SUBSCRIPTION SYSTEM ---
    const getSubscriptionHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        if (ds) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_user_subscriptions WHERE user_id = $1 LIMIT 1', [currentUserId]);
                if (rows && rows.length > 0) {
                    const r = rows[0];
                    return reply.send({
                        planId: r.plan_id || 'free',
                        planName: r.plan_name || 'Anticeil Free Tier',
                        status: r.status || 'none',
                        renewsAt: r.renews_at,
                        boostSlots: Number(r.boost_slots) || 0,
                        perks: r.plan_id === 'nectar_boost'
                            ? ['Custom Emojis di semua colony', 'Upload file hingga 500MB', 'Streaming HD 1080p 60fps', '2x Colony Boost gratis tiap bulan']
                            : r.plan_id === 'nectar_basic'
                            ? ['Custom Emojis di semua colony', 'Upload file hingga 50MB', 'Streaming HD 720p 60fps', 'Akses lencana Pollen eksklusif']
                            : ['Akses chat standar', 'Upload file hingga 25MB', 'Voice chat 64kbps']
                    });
                }
            } catch (e) {}
        }
        return reply.send({
            planId: 'free',
            planName: 'Anticeil Free Tier',
            status: 'none',
            boostSlots: 0,
            perks: ['Akses chat standar', 'Upload file hingga 25MB', 'Voice chat 64kbps']
        });
    };

    const updateSubscriptionHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { planId, status, boostSlots, renewsAt } = req.body || {};
        const safePlanId = planId || 'free';
        const safePlanName = safePlanId === 'nectar_boost' ? 'Nectar Tier' : safePlanId === 'nectar_basic' ? 'Pollen Tier' : 'Anticeil Free Tier';
        const safeStatus = status || 'active';
        const safeBoost = boostSlots !== undefined ? boostSlots : (safePlanId === 'nectar_boost' ? 2 : 0);
        const renewDate = renewsAt || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

        if (ds) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6, NOW())
                    ON CONFLICT (user_id) DO UPDATE SET
                        plan_id = $2,
                        plan_name = $3,
                        status = $4,
                        boost_slots = $5,
                        renews_at = $6,
                        updated_at = NOW()
                `, [currentUserId, safePlanId, safePlanName, safeStatus, safeBoost, renewDate]);
            } catch (e) {}
        }

        return reply.send({
            planId: safePlanId,
            planName: safePlanName,
            status: safeStatus,
            renewsAt: renewDate,
            boostSlots: safeBoost,
            perks: safePlanId === 'nectar_boost'
                ? ['Custom Emojis di semua colony', 'Upload file hingga 500MB', 'Streaming HD 1080p 60fps', '2x Colony Boost gratis tiap bulan']
                : safePlanId === 'nectar_basic'
                ? ['Custom Emojis di semua colony', 'Upload file hingga 50MB', 'Streaming HD 720p 60fps', 'Akses lencana Pollen eksklusif']
                : ['Akses chat standar', 'Upload file hingga 25MB', 'Voice chat 64kbps']
        });
    };

    const cancelSubscriptionHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        if (ds) {
            try {
                await ds.query(`
                    UPDATE anticeil_user_subscriptions
                    SET status = 'canceled', plan_id = 'free', plan_name = 'Anticeil Free Tier', boost_slots = 0, updated_at = NOW()
                    WHERE user_id = $1
                `, [currentUserId]);
            } catch (e) {}
        }
        return reply.send({
            planId: 'free',
            planName: 'Anticeil Free Tier',
            status: 'none',
            boostSlots: 0,
            perks: ['Akses chat standar', 'Upload file hingga 25MB', 'Voice chat 64kbps']
        });
    };

    // ── Shared Order Resolver & Fulfillment (Midtrans & Mayar Production) ──
    const resolveOrderPricingAndMeta = async (req, ds) => {
        const currentUserId = (() => {
            const resolved = getReqUserId(req);
            return resolved && resolved !== 'default-user' ? resolved : (req.principal?.id || (req.user && req.user.id) || 'me');
        })();
        const body = req.body || {};
        const { plan, isGift, giftType, type, count, isShop, itemId, itemName, price, amount, colonyId } = body;
        const isGiftOrder = isGift === true || Boolean(giftType) || (typeof plan === 'string' && plan.startsWith('gift_'));
        const isBoostOrder = body.isBoost === true || type === 'colony_boost' || plan === 'colony_boost';
        const isShopOrder = Boolean(isShop || itemId);
        let planId = 'nectar_boost';
        let grossAmount = 85000;
        let finalItemName = 'Anticeil Nectar VIP Monthly Subscription';

        if (isGiftOrder) {
            const giftKey = String(giftType || plan || '').toLowerCase();
            if (giftKey === 'royal' || giftKey === 'royal_enterprise' || giftKey === 'gift_royal') {
                planId = 'royal_enterprise';
                grossAmount = 499000;
                finalItemName = 'Hadiah Anticeil: Royal Enterprise (1 Bulan)';
            } else if (giftKey === 'nectar_basic' || giftKey === 'pollen' || giftKey === 'pollen_1m' || giftKey === 'gift_pollen') {
                planId = 'nectar_basic';
                grossAmount = 29000;
                finalItemName = 'Hadiah Anticeil: Pollen Tier (1 Bulan)';
            } else if (giftKey === 'boost_1m' || giftKey === 'gift_boost') {
                planId = 'boost_1m';
                grossAmount = 65000;
                finalItemName = 'Hadiah Anticeil: 2x Colony Boost (1 Bulan)';
            } else if (giftKey === 'nectar_1y' || giftKey === 'gift_nectar_1y') {
                planId = 'nectar_1y';
                grossAmount = 850000;
                finalItemName = 'Hadiah Anticeil: Nectar VIP (1 Tahun)';
            } else {
                planId = 'nectar_boost';
                grossAmount = 85000;
                finalItemName = 'Hadiah Anticeil: Nectar VIP (1 Bulan)';
            }
        } else if (isBoostOrder) {
            const boostCount = Number(count) || 1;
            const unitPrice = boostCount >= 5 ? 30000 : boostCount >= 3 ? 33000 : 35000;
            planId = 'colony_boost';
            grossAmount = unitPrice * boostCount;
            finalItemName = `Anticeil: ${boostCount}x Colony Boost Slot`;
        } else if (isShopOrder) {
            planId = `shop_${itemId || 'item'}`;
            grossAmount = Number(price || amount) || 65000;
            finalItemName = itemName || `Item Shop #${itemId}`;
        } else {
            const planKey = String(plan || 'nectar_boost').toLowerCase();
            const isRoyal = planKey === 'royal_enterprise' || planKey === 'royal';
            const isPollen = planKey === 'nectar_basic' || planKey === 'pollen';
            planId = isRoyal ? 'royal_enterprise' : isPollen ? 'nectar_basic' : 'nectar_boost';
            grossAmount = isRoyal ? 499000 : isPollen ? 29000 : 85000;
            finalItemName = isRoyal
                ? 'Anticeil Royal Enterprise Monthly Subscription'
                : isPollen
                ? 'Anticeil Pollen Monthly Subscription'
                : 'Anticeil Nectar VIP Monthly Subscription';
        }

        const orderId = isGiftOrder
            ? `AC-GFT-${planId === 'royal_enterprise' ? 'ROY' : planId === 'nectar_basic' ? 'POL' : planId === 'boost_1m' ? 'BST' : planId === 'nectar_1y' ? 'YEA' : 'NEC'}-${Date.now()}`
            : isBoostOrder
            ? `AC-BST-${count || 1}-${Date.now()}`
            : isShopOrder
            ? `AC-SHP-${Date.now()}`
            : `AC-SUB-${planId === 'royal_enterprise' ? 'ROY' : planId === 'nectar_basic' ? 'POL' : 'NEC'}-${Date.now()}`;

        let userEmail = 'anticeil.user@gmail.com';
        let userName = 'Anticeil User';
        if (ds && currentUserId !== 'me') {
            try {
                const profile = await getDbUserProfile(ds, currentUserId);
                if (profile) {
                    if (profile.email) userEmail = profile.email;
                    if (profile.name) userName = profile.name;
                }
            } catch (e) {}
        }

        return {
            currentUserId,
            userName,
            userEmail,
            orderId,
            planId,
            grossAmount,
            itemName: finalItemName,
            isGiftOrder,
            isBoostOrder,
            isShopOrder,
            itemId,
            count: Number(count) || 1,
            colonyId,
        };
    };

    const fulfillBillingOrder = async (ds, { orderId, planId, targetUserId, itemDesc, paymentType, isGift, isShop, itemId, isBoost, count }) => {
        if (ds) {
            try {
                await ds.query(`
                    UPDATE anticeil_billing_transactions
                    SET status = 'settlement', payment_type = $2, updated_at = NOW()
                    WHERE id = $1
                `, [orderId, paymentType || 'mayar']);
            } catch (e) {}
        }

        if (isGift) {
            if (ds) {
                try {
                    const existingGifts = await ds.query('SELECT * FROM anticeil_gifts WHERE order_id = $1 LIMIT 1', [orderId]);
                    if (existingGifts && existingGifts.length > 0) {
                        const eg = existingGifts[0];
                        return { success: true, status: 'settlement', isGift: true, code: eg.code, gift: eg, message: 'Hadiah berhasil diverifikasi!' };
                    }
                } catch (e) {}
            }
            const prefix = planId === 'nectar_basic' ? 'POLLEN' : planId === 'boost_1m' ? 'BOOST' : 'NECTAR';
            const randPart1 = Math.random().toString(36).substring(2, 6).toUpperCase();
            const randPart2 = Math.random().toString(36).substring(2, 6).toUpperCase();
            const code = `${prefix}-${randPart1}-${randPart2}`;
            const giftId = `gift-${Date.now()}-${randPart1}`;
            const giftTitle = itemDesc || (planId === 'nectar_basic' ? 'Hadiah Pollen (1 Bulan)' : planId === 'boost_1m' ? 'Hadiah 2x Colony Boost' : planId === 'nectar_1y' ? 'Hadiah Nectar VIP (1 Tahun)' : 'Hadiah Nectar VIP (1 Bulan)');
            if (ds) {
                try {
                    await ds.query(`
                        INSERT INTO anticeil_gifts (id, sender_user_id, code, type, title, order_id, redeemed, created_at, updated_at)
                        VALUES ($1, $2, $3, $4, $5, $6, FALSE, NOW(), NOW())
                    `, [giftId, targetUserId, code, planId, giftTitle, orderId]);
                } catch (e) {}
            }
            return {
                success: true,
                status: 'settlement',
                isGift: true,
                code,
                gift: { id: giftId, code, type: planId, title: giftTitle, redeemed: false, createdAt: new Date().toISOString() },
                message: 'Hadiah berhasil dibeli! Kode voucher telah siap dibagikan.',
            };
        }

        if (isShop) {
            return { success: true, status: 'settlement', isShop: true, itemId, message: 'Item berhasil dibeli!' };
        }

        if (isBoost || planId === 'colony_boost') {
            return { success: true, status: 'settlement', message: `Berhasil menambahkan ${count || 1} Colony Boost!` };
        }

        const planName = planId === 'royal_enterprise' ? 'Royal Enterprise' : planId === 'nectar_boost' ? 'Nectar Tier' : 'Pollen Tier';
        const boostSlots = planId === 'royal_enterprise' ? 10 : planId === 'nectar_boost' ? 2 : 0;
        const renewDate = new Date();
        renewDate.setMonth(renewDate.getMonth() + 1);
        if (ds) {
            try {
                await ds.query(`
                    INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                    VALUES ($1, $2, $3, 'active', $4, $5, NOW())
                    ON CONFLICT (user_id) DO UPDATE SET
                        plan_id = $2,
                        plan_name = $3,
                        status = 'active',
                        boost_slots = $4,
                        renews_at = $5,
                        updated_at = NOW()
                `, [targetUserId, planId, planName, boostSlots, renewDate.toISOString()]);
            } catch (e) {}
        }
        return { success: true, status: 'settlement', plan: planId, message: 'Langganan berhasil diaktifkan!' };
    };

    const createMayarCheckoutHandler = async (req, reply) => {
        const apiKey = (process.env.MAYAR_API_KEY || '').trim();
        const baseUrl = (process.env.MAYAR_BASE_URL || 'https://api.mayar.id/hl/v1').replace(/\/+$/, '');
        if (!apiKey) {
            return reply.send({ configured: false, paymentUrl: '', orderId: '' });
        }

        const ds = await getDb();
        const meta = await resolveOrderPricingAndMeta(req, ds);
        const body = req.body || {};
        const origin = (req.headers?.origin || process.env.AP_FRONTEND_URL || 'https://app.anticeil.com').replace(/\/+$/, '');
        const redirectUrl = body.redirectUrl || `${origin}/?mayarOrder=${encodeURIComponent(meta.orderId)}`;
        const expiredAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

        try {
            const res = await fetch(`${baseUrl}/payment/create`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    name: meta.userName,
                    email: meta.userEmail,
                    amount: Math.round(meta.grossAmount),
                    mobile: '080000000000',
                    redirectUrl,
                    description: `${meta.itemName} (${meta.orderId})`,
                    expiredAt,
                }),
            });
            const json = await res.json();
            const d = json?.data || json;
            const paymentId = d?.id || d?.paymentLinkId;
            const paymentUrl = d?.link || d?.paymentUrl;

            if (!res.ok || !paymentId || !paymentUrl) {
                return reply.send({
                    configured: true,
                    paymentUrl: '',
                    orderId: meta.orderId,
                    error: json?.messages || json?.message || 'Gagal membuat link pembayaran Mayar',
                });
            }

            if (ds) {
                try {
                    await ds.query(`
                        INSERT INTO anticeil_billing_transactions (id, user_id, plan_id, description, amount, currency, status, snap_token, payment_type)
                        VALUES ($1, $2, $3, $4, $5, 'IDR', 'pending', $6, 'mayar')
                        ON CONFLICT (id) DO UPDATE SET snap_token = $6, updated_at = NOW()
                    `, [meta.orderId, meta.currentUserId, meta.planId, meta.itemName, meta.grossAmount, `mayar_${paymentId}`]);
                } catch (e) {}
            }
            await kvSet(`mayar_order_${meta.orderId}`, { ...meta, paymentId: String(paymentId) });
            await kvSet(`mayar_payment_${paymentId}`, { orderId: meta.orderId });

            return reply.send({
                configured: true,
                paymentId: String(paymentId),
                paymentUrl: String(paymentUrl),
                orderId: meta.orderId,
            });
        } catch (err) {
            return reply.send({
                configured: true,
                paymentUrl: '',
                orderId: meta.orderId,
                error: err?.message || 'Gagal menghubungi Mayar API',
            });
        }
    };

    const verifyMayarPaymentHandler = async (req, reply) => {
        const apiKey = (process.env.MAYAR_API_KEY || '').trim();
        const baseUrl = (process.env.MAYAR_BASE_URL || 'https://api.mayar.id/hl/v1').replace(/\/+$/, '');
        const { orderId, paymentId } = req.body || {};
        let resolvedOrderId = orderId;

        if (!resolvedOrderId && paymentId) {
            const map = await kvGet(`mayar_payment_${paymentId}`, null);
            resolvedOrderId = map?.orderId;
        }
        if (!resolvedOrderId) {
            return reply.status(400).send({ success: false, message: 'orderId atau paymentId wajib diisi' });
        }

        const ds = await getDb();
        const cached = await kvGet(`mayar_order_${resolvedOrderId}`, null);
        let resolvedPaymentId = paymentId || cached?.paymentId;
        let planId = cached?.planId || 'nectar_boost';
        let targetUserId = cached?.currentUserId || getReqUserId(req);
        let itemDesc = cached?.itemName || '';

        if (ds) {
            try {
                const txRows = await ds.query('SELECT user_id, plan_id, description, status, snap_token FROM anticeil_billing_transactions WHERE id = $1 LIMIT 1', [resolvedOrderId]);
                if (txRows && txRows[0]) {
                    if (!resolvedPaymentId && typeof txRows[0].snap_token === 'string' && txRows[0].snap_token.startsWith('mayar_')) {
                        resolvedPaymentId = txRows[0].snap_token.replace(/^mayar_/, '');
                    }
                    if (txRows[0].user_id) targetUserId = txRows[0].user_id;
                    if (txRows[0].plan_id) planId = txRows[0].plan_id;
                    if (txRows[0].description) itemDesc = txRows[0].description;
                    if (txRows[0].status === 'settlement') {
                        return reply.send({ success: true, status: 'settlement', plan: planId, message: 'Pembayaran Mayar sudah terverifikasi!' });
                    }
                }
            } catch (e) {}
        }

        if (!apiKey || !resolvedPaymentId) {
            return reply.send({ success: false, status: 'pending', message: 'Pembayaran Mayar belum selesai' });
        }

        try {
            const res = await fetch(`${baseUrl}/payment/${encodeURIComponent(resolvedPaymentId)}`, {
                headers: { Authorization: `Bearer ${apiKey}` },
            });
            const json = await res.json();
            const d = json?.data || json;
            const status = String(d?.status || '').toLowerCase();
            const isPaid = status === 'paid' || status === 'settled' || status === 'success';
            if (!isPaid) {
                return reply.send({ success: false, status: status || 'pending', message: 'Pembayaran Mayar belum selesai.' });
            }

            const result = await fulfillBillingOrder(ds, {
                orderId: resolvedOrderId,
                planId,
                targetUserId,
                itemDesc,
                paymentType: 'mayar',
                isGift: cached?.isGiftOrder || resolvedOrderId.includes('-GFT-'),
                isShop: cached?.isShopOrder || resolvedOrderId.includes('-SHP-'),
                itemId: cached?.itemId,
                isBoost: cached?.isBoostOrder || resolvedOrderId.includes('-BST-'),
                count: cached?.count || 1,
            });
            return reply.send(result);
        } catch (err) {
            return reply.send({ success: false, status: 'pending', message: err?.message || 'Gagal memverifikasi pembayaran Mayar' });
        }
    };

    const handleMayarWebhookHandler = async (req, reply) => {
        const expectedToken = (process.env.MAYAR_WEBHOOK_TOKEN || '').trim();
        if (expectedToken) {
            const incomingToken =
                req.headers?.['x-callback-token'] ||
                req.headers?.['x-mayar-token'] ||
                (req.headers?.['authorization'] || '').replace(/^Bearer\s+/i, '');
            if (incomingToken !== expectedToken) {
                return reply.status(401).send({ ok: false, message: 'Invalid Mayar webhook token' });
            }
        }

        const payload = req.body || {};
        const event = String(payload?.event || '').toLowerCase();
        const data = payload?.data || payload;
        const status = String(data?.status || '').toLowerCase();
        const isPaid = event === 'payment.received' || status === 'paid' || status === 'settled' || status === 'success';
        if (!isPaid) return reply.send({ ok: true, ignored: true });

        const paymentId = data?.productId || data?.paymentLinkId || data?.id;
        let orderId;
        if (paymentId) {
            const map = await kvGet(`mayar_payment_${paymentId}`, null);
            orderId = map?.orderId;
        }
        if (!orderId && typeof data?.productDescription === 'string') {
            const m = data.productDescription.match(/AC-[A-Z0-9-]+|ATC-\d+-[A-Z0-9]+/);
            if (m) orderId = m[0];
        }
        if (!orderId) return reply.send({ ok: true, matched: false });

        const ds = await getDb();
        const cached = await kvGet(`mayar_order_${orderId}`, null);
        await fulfillBillingOrder(ds, {
            orderId,
            planId: cached?.planId || 'nectar_boost',
            targetUserId: cached?.currentUserId || 'me',
            itemDesc: cached?.itemName || '',
            paymentType: 'mayar',
            isGift: cached?.isGiftOrder || orderId.includes('-GFT-'),
            isShop: cached?.isShopOrder || orderId.includes('-SHP-'),
            itemId: cached?.itemId,
            isBoost: cached?.isBoostOrder || orderId.includes('-BST-'),
            count: cached?.count || 1,
        });
        return reply.send({ ok: true, matched: true, orderId });
    };

    const createMidtransTokenHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { plan, isGift, giftType, type, count } = req.body || {};
        const isGiftOrder = isGift === true || (typeof plan === 'string' && plan.startsWith('gift_'));
        const isBoostOrder = type === 'colony_boost' || plan === 'colony_boost';
        let planId = 'nectar_boost';
        let grossAmount = 85000;
        let itemName = 'Anticeil Nectar VIP Monthly Subscription';

        if (isGiftOrder) {
            const giftKey = (giftType || plan || '').toLowerCase();
            if (giftKey === 'royal' || giftKey === 'royal_enterprise' || giftKey === 'gift_royal') {
                planId = 'royal_enterprise';
                grossAmount = 499000;
                itemName = 'Hadiah Anticeil: Royal Enterprise (1 Bulan)';
            } else if (giftKey === 'nectar_basic' || giftKey === 'pollen' || giftKey === 'pollen_1m' || giftKey === 'gift_pollen') {
                planId = 'nectar_basic';
                grossAmount = 29000;
                itemName = 'Hadiah Anticeil: Pollen Tier (1 Bulan)';
            } else if (giftKey === 'boost_1m' || giftKey === 'gift_boost') {
                planId = 'boost_1m';
                grossAmount = 65000;
                itemName = 'Hadiah Anticeil: 2x Colony Boost (1 Bulan)';
            } else if (giftKey === 'nectar_1y' || giftKey === 'gift_nectar_1y') {
                planId = 'nectar_1y';
                grossAmount = 850000;
                itemName = 'Hadiah Anticeil: Nectar VIP (1 Tahun)';
            } else {
                planId = 'nectar_boost';
                grossAmount = 85000;
                itemName = 'Hadiah Anticeil: Nectar VIP (1 Bulan)';
            }
        } else if (isBoostOrder) {
            const boostCount = Number(count) || 1;
            const unitPrice = boostCount >= 5 ? 30000 : boostCount >= 3 ? 33000 : 35000;
            planId = 'colony_boost';
            grossAmount = unitPrice * boostCount;
            itemName = `Anticeil: ${boostCount}x Colony Boost Slot`;
        } else {
            const planKey = (plan || 'nectar_boost').toLowerCase();
            const isRoyal = planKey === 'royal_enterprise' || planKey === 'royal';
            const isPollen = planKey === 'nectar_basic' || planKey === 'pollen';
            planId = isRoyal ? 'royal_enterprise' : isPollen ? 'nectar_basic' : 'nectar_boost';
            grossAmount = isRoyal ? 499000 : isPollen ? 29000 : 85000;
            itemName = isRoyal
                ? 'Anticeil Royal Enterprise Monthly Subscription'
                : isPollen
                ? 'Anticeil Pollen Monthly Subscription'
                : 'Anticeil Nectar VIP Monthly Subscription';
        }

        const serverKey = process.env.AP_MIDTRANS_SERVER_KEY || '';
        const clientKey = process.env.AP_MIDTRANS_CLIENT_KEY || 'Mid-client-yRBpRaqmL0lFDRLN';
        const isProduction = process.env.AP_MIDTRANS_IS_PRODUCTION === 'true';
        const auth = Buffer.from(`${serverKey}:`).toString('base64');

        const orderId = isGiftOrder
            ? `AC-GFT-${planId === 'royal_enterprise' ? 'ROY' : planId === 'nectar_basic' ? 'POL' : planId === 'boost_1m' ? 'BST' : planId === 'nectar_1y' ? 'YEA' : 'NEC'}-${Date.now()}`
            : isBoostOrder
            ? `AC-BST-${count || 1}-${Date.now()}`
            : `AC-SUB-${planId === 'royal_enterprise' ? 'ROY' : planId === 'nectar_basic' ? 'POL' : 'NEC'}-${Date.now()}`;
        let userEmail = 'anticeil.user@gmail.com';
        let userName = 'Anticeil User';

        if (ds && currentUserId !== 'me') {
            try {
                const profile = await getDbUserProfile(ds, currentUserId);
                if (profile) {
                    if (profile.email) userEmail = profile.email;
                    if (profile.name) userName = profile.name;
                }
            } catch (e) {}
        }

        const snapPayload = {
            transaction_details: { order_id: orderId, gross_amount: grossAmount },
            customer_details: { first_name: userName, email: userEmail },
            item_details: [{ id: planId, price: grossAmount, quantity: 1, name: itemName }],
        };

        const endpoint = isProduction
            ? 'https://app.midtrans.com/snap/v1/transactions'
            : 'https://app.sandbox.midtrans.com/snap/v1/transactions';

        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: `Basic ${auth}`,
                },
                body: JSON.stringify(snapPayload),
            });
            const data = await res.json();
            if (data?.token) {
                if (ds) {
                    try {
                        await ds.query(`
                            INSERT INTO anticeil_billing_transactions (id, user_id, plan_id, description, amount, currency, status, snap_token)
                            VALUES ($1, $2, $3, $4, $5, 'IDR', 'pending', $6)
                            ON CONFLICT (id) DO UPDATE SET snap_token = $6, updated_at = NOW()
                        `, [orderId, currentUserId, planId, itemName, grossAmount, data.token]);
                    } catch (e) {}
                }
                return reply.send({
                    snapToken: data.token,
                    redirectUrl: data.redirect_url,
                    orderId,
                    clientKey
                });
            }
            return reply.status(502).send({ error: data?.error_messages?.[0] || 'Gagal membuat token pembayaran Midtrans' });
        } catch (err) {
            return reply.status(500).send({ error: err.message });
        }
    };

    const verifyMidtransPaymentHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { orderId } = req.body || {};
        if (!orderId) {
            return reply.status(400).send({ success: false, message: 'orderId diperlukan' });
        }

        const serverKey = process.env.AP_MIDTRANS_SERVER_KEY || '';
        const isProduction = process.env.AP_MIDTRANS_IS_PRODUCTION === 'true';
        const auth = Buffer.from(`${serverKey}:`).toString('base64');

        const endpoint = isProduction
            ? `https://api.midtrans.com/v2/${orderId}/status`
            : `https://api.sandbox.midtrans.com/v2/${orderId}/status`;

        try {
            const res = await fetch(endpoint, {
                headers: {
                    Accept: 'application/json',
                    Authorization: `Basic ${auth}`,
                },
            });
            const data = await res.json();
            const txStatus = data?.transaction_status;
            const fraudStatus = data?.fraud_status;

            const isSuccess = txStatus === 'settlement' || (txStatus === 'capture' && fraudStatus === 'accept');

            if (isSuccess) {
                const isGift = orderId.includes('-GFT-');
                let planId = orderId.includes('-ROY-') ? 'royal_enterprise' : orderId.includes('-POL-') ? 'nectar_basic' : orderId.includes('-BST-') ? 'boost_1m' : orderId.includes('-YEA-') ? 'nectar_1y' : 'nectar_boost';
                let targetUserId = currentUserId;

                if (ds) {
                    try {
                        const txRows = await ds.query('SELECT user_id, plan_id, description FROM anticeil_billing_transactions WHERE id = $1 LIMIT 1', [orderId]);
                        let itemDesc = '';
                        if (txRows && txRows.length > 0) {
                            if (txRows[0].user_id) targetUserId = txRows[0].user_id;
                            if (txRows[0].plan_id) planId = txRows[0].plan_id;
                            if (txRows[0].description) itemDesc = txRows[0].description;
                        }

                        await ds.query(`
                            UPDATE anticeil_billing_transactions
                            SET status = 'settlement', payment_type = $2, updated_at = NOW()
                            WHERE id = $1
                        `, [orderId, data.payment_type || 'midtrans']);

                        if (isGift) {
                            // Check if gift already generated
                            const existingGifts = await ds.query('SELECT * FROM anticeil_gifts WHERE order_id = $1 LIMIT 1', [orderId]);
                            if (existingGifts && existingGifts.length > 0) {
                                const eg = existingGifts[0];
                                return reply.send({
                                    success: true,
                                    status: 'settlement',
                                    isGift: true,
                                    code: eg.code,
                                    gift: eg,
                                    message: 'Hadiah berhasil diverifikasi!'
                                });
                            }

                            const prefix = planId === 'nectar_basic' ? 'POLLEN' : planId === 'boost_1m' ? 'BOOST' : 'NECTAR';
                            const randPart1 = Math.random().toString(36).substring(2, 6).toUpperCase();
                            const randPart2 = Math.random().toString(36).substring(2, 6).toUpperCase();
                            const code = `${prefix}-${randPart1}-${randPart2}`;
                            const giftId = `gift-${Date.now()}-${randPart1}`;
                            const giftTitle = itemDesc || (planId === 'nectar_basic' ? 'Hadiah Pollen (1 Bulan)' : planId === 'boost_1m' ? 'Hadiah 2x Colony Boost' : planId === 'nectar_1y' ? 'Hadiah Nectar VIP (1 Tahun)' : 'Hadiah Nectar VIP (1 Bulan)');

                            await ds.query(`
                                INSERT INTO anticeil_gifts (id, sender_user_id, code, type, title, order_id, redeemed, created_at, updated_at)
                                VALUES ($1, $2, $3, $4, $5, $6, FALSE, NOW(), NOW())
                            `, [giftId, targetUserId, code, planId, giftTitle, orderId]);

                            return reply.send({
                                success: true,
                                status: 'settlement',
                                isGift: true,
                                code,
                                gift: {
                                    id: giftId,
                                    code,
                                    type: planId,
                                    title: giftTitle,
                                    redeemed: false,
                                    createdAt: new Date().toISOString()
                                },
                                message: 'Hadiah berhasil dibeli! Kode voucher telah siap dibagikan.'
                            });
                        }

                        // Regular subscription activation
                        const planName = planId === 'nectar_boost' ? 'Nectar Tier' : 'Pollen Tier';
                        const boostSlots = planId === 'nectar_boost' ? 2 : 0;
                        const renewDate = new Date();
                        renewDate.setMonth(renewDate.getMonth() + 1);

                        await ds.query(`
                            INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                            VALUES ($1, $2, $3, 'active', $4, $5, NOW())
                            ON CONFLICT (user_id) DO UPDATE SET
                                plan_id = $2,
                                plan_name = $3,
                                status = 'active',
                                boost_slots = $4,
                                renews_at = $5,
                                updated_at = NOW()
                        `, [targetUserId, planId, planName, boostSlots, renewDate.toISOString()]);
                    } catch (e) {}
                }

                return reply.send({
                    success: true,
                    status: 'settlement',
                    plan: planId,
                    message: 'Langganan berhasil diaktifkan!'
                });
            }

            return reply.send({
                success: false,
                status: txStatus || 'unknown',
                message: data?.status_message || 'Pembayaran belum diselesaikan'
            });
        } catch (err) {
            return reply.status(500).send({ success: false, message: err.message });
        }
    };

    const handleMidtransWebhookHandler = async (req, reply) => {
        const body = req.body || {};
        const orderId = body.order_id;
        const txStatus = body.transaction_status;
        const fraudStatus = body.fraud_status;

        if (orderId && (txStatus === 'settlement' || (txStatus === 'capture' && fraudStatus === 'accept'))) {
            const ds = await getDb();
            if (ds) {
                try {
                    const isGift = orderId.includes('-GFT-');
                    let planId = orderId.includes('-POL-') ? 'nectar_basic' : orderId.includes('-BST-') ? 'boost_1m' : orderId.includes('-YEA-') ? 'nectar_1y' : 'nectar_boost';
                    let targetUserId = 'me';
                    let itemDesc = '';

                    const txRows = await ds.query('SELECT user_id, plan_id, description FROM anticeil_billing_transactions WHERE id = $1 LIMIT 1', [orderId]);
                    if (txRows && txRows.length > 0) {
                        if (txRows[0].user_id) targetUserId = txRows[0].user_id;
                        if (txRows[0].plan_id) planId = txRows[0].plan_id;
                        if (txRows[0].description) itemDesc = txRows[0].description;
                    }

                    await ds.query(`
                        UPDATE anticeil_billing_transactions
                        SET status = 'settlement', payment_type = $2, updated_at = NOW()
                        WHERE id = $1
                    `, [orderId, body.payment_type || 'midtrans']);

                    if (isGift) {
                        const existingGifts = await ds.query('SELECT * FROM anticeil_gifts WHERE order_id = $1 LIMIT 1', [orderId]);
                        if (!existingGifts || existingGifts.length === 0) {
                            const prefix = planId === 'nectar_basic' ? 'POLLEN' : planId === 'boost_1m' ? 'BOOST' : 'NECTAR';
                            const randPart1 = Math.random().toString(36).substring(2, 6).toUpperCase();
                            const randPart2 = Math.random().toString(36).substring(2, 6).toUpperCase();
                            const code = `${prefix}-${randPart1}-${randPart2}`;
                            const giftId = `gift-${Date.now()}-${randPart1}`;
                            const giftTitle = itemDesc || (planId === 'nectar_basic' ? 'Hadiah Pollen (1 Bulan)' : planId === 'boost_1m' ? 'Hadiah 2x Colony Boost' : planId === 'nectar_1y' ? 'Hadiah Nectar VIP (1 Tahun)' : 'Hadiah Nectar VIP (1 Bulan)');

                            await ds.query(`
                                INSERT INTO anticeil_gifts (id, sender_user_id, code, type, title, order_id, redeemed, created_at, updated_at)
                                VALUES ($1, $2, $3, $4, $5, $6, FALSE, NOW(), NOW())
                            `, [giftId, targetUserId, code, planId, giftTitle, orderId]);
                        }
                    } else {
                        const planName = planId === 'nectar_boost' ? 'Nectar Tier' : 'Pollen Tier';
                        const boostSlots = planId === 'nectar_boost' ? 2 : 0;
                        const renewDate = new Date();
                        renewDate.setMonth(renewDate.getMonth() + 1);

                        await ds.query(`
                            INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                            VALUES ($1, $2, $3, 'active', $4, $5, NOW())
                            ON CONFLICT (user_id) DO UPDATE SET
                                plan_id = $2,
                                plan_name = $3,
                                status = 'active',
                                boost_slots = $4,
                                renews_at = $5,
                                updated_at = NOW()
                        `, [targetUserId, planId, planName, boostSlots, renewDate.toISOString()]);
                    }
                } catch (e) {}
            }
        }
        return reply.send({ status: 'ok' });
    };

    const getTransactionsHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        if (ds) {
            try {
                const rows = await ds.query(`
                    SELECT id, description, amount, currency, status, payment_type as "paymentMethod", created_at as date
                    FROM anticeil_billing_transactions
                    WHERE user_id = $1
                    ORDER BY created_at DESC
                    LIMIT 20
                `, [currentUserId]);
                if (rows && rows.length > 0) {
                    return reply.send(rows);
                }
            } catch (e) {}
        }
        return reply.send([]);
    };

    const getPaymentMethodsHandler = async (req, reply) => {
        return reply.send([
            {
                id: 'pm-qris',
                name: 'QRIS / GoPay / ShopeePay (Midtrans)',
                type: 'e-wallet',
                details: 'Instant QRIS, GoPay & E-Wallet Sandbox',
                isDefault: true,
                createdAt: new Date().toISOString(),
            },
            {
                id: 'pm-va',
                name: 'Virtual Account (BCA, BNI, Mandiri, BRI)',
                type: 'bank_transfer',
                details: 'Instant Bank Virtual Account',
                isDefault: false,
                createdAt: new Date().toISOString(),
            }
        ]);
    };

    const getGiftsHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        let gifts = [];
        let giftingCount = 0;
        if (ds) {
            try {
                const rows = await ds.query(
                    'SELECT * FROM anticeil_gifts WHERE sender_user_id = $1 OR recipient_user_id = $1 ORDER BY created_at DESC',
                    [currentUserId]
                );
                if (rows) {
                    gifts = rows.map(r => ({
                        id: r.id,
                        code: r.code,
                        type: r.type,
                        title: r.title,
                        senderUserId: r.sender_user_id,
                        recipientEmail: r.recipient_email,
                        recipientUserId: r.recipient_user_id,
                        redeemed: r.redeemed,
                        redeemedAt: r.redeemed_at,
                        orderId: r.order_id,
                        createdAt: r.created_at
                    }));
                }
                const countRes = await ds.query(
                    'SELECT COUNT(*)::int as count FROM anticeil_gifts WHERE sender_user_id = $1',
                    [currentUserId]
                );
                if (countRes && countRes.length > 0) {
                    giftingCount = countRes[0].count || 0;
                }
            } catch (e) {}
        }
        return reply.send({ gifts, giftingCount });
    };

    const redeemGiftHandler = async (req, reply) => {
        const ds = await getDb();
        const currentUserId = req.principal?.id || (req.user && req.user.id) || 'me';
        const { code } = req.body || {};
        if (!code || !code.trim()) {
            return reply.status(400).send({ success: false, message: 'Kode hadiah tidak boleh kosong' });
        }
        const cleanCode = code.trim().toUpperCase();

        if (ds) {
            try {
                const rows = await ds.query('SELECT * FROM anticeil_gifts WHERE UPPER(code) = $1 LIMIT 1', [cleanCode]);
                if (!rows || rows.length === 0) {
                    return reply.status(404).send({ success: false, message: 'Kode hadiah tidak ditemukan atau tidak valid' });
                }
                const g = rows[0];
                if (g.redeemed) {
                    return reply.status(400).send({ success: false, message: 'Kode hadiah ini sudah pernah diklaim sebelumnya' });
                }

                await ds.query(
                    'UPDATE anticeil_gifts SET redeemed = TRUE, redeemed_at = NOW(), recipient_user_id = $2, updated_at = NOW() WHERE id = $1',
                    [g.id, currentUserId]
                );

                let planId = g.type === 'nectar_basic' ? 'nectar_basic' : 'nectar_boost';
                let planName = planId === 'nectar_basic' ? 'Pollen Tier (Hadiah)' : 'Nectar VIP (Hadiah)';
                let boostSlots = planId === 'nectar_basic' ? 0 : 2;
                const renewDate = new Date();
                if (g.type === 'nectar_1y') {
                    renewDate.setFullYear(renewDate.getFullYear() + 1);
                } else {
                    renewDate.setMonth(renewDate.getMonth() + 1);
                }

                if (g.type === 'boost_1m') {
                    await ds.query(`
                        INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                        VALUES ($1, 'free', 'Anticeil Free Tier', 'active', 2, $2, NOW())
                        ON CONFLICT (user_id) DO UPDATE SET
                            boost_slots = anticeil_user_subscriptions.boost_slots + 2,
                            updated_at = NOW()
                    `, [currentUserId, renewDate.toISOString()]);
                } else {
                    await ds.query(`
                        INSERT INTO anticeil_user_subscriptions (user_id, plan_id, plan_name, status, boost_slots, renews_at, updated_at)
                        VALUES ($1, $2, $3, 'active', $4, $5, NOW())
                        ON CONFLICT (user_id) DO UPDATE SET
                            plan_id = $2,
                            plan_name = $3,
                            status = 'active',
                            boost_slots = CASE WHEN $4 > 0 THEN anticeil_user_subscriptions.boost_slots + $4 ELSE anticeil_user_subscriptions.boost_slots END,
                            renews_at = $5,
                            updated_at = NOW()
                    `, [currentUserId, planId, planName, boostSlots, renewDate.toISOString()]);
                }

                return reply.send({
                    success: true,
                    gift: {
                        id: g.id,
                        code: g.code,
                        type: g.type,
                        title: g.title,
                        redeemed: true,
                        redeemedAt: new Date().toISOString()
                    },
                    message: `Selamat! Hadiah "${g.title}" berhasil diklaim dan paket Anda aktif!`
                });
            } catch (e) {
                return reply.status(500).send({ success: false, message: e.message });
            }
        }

        return reply.status(500).send({ success: false, message: 'Database tidak tersedia' });
    };

    // --- REGISTER BILLING ENDPOINTS (Supports both /v1/billing/* and /api/v1/billing/*) ---
    const billingPrefixes = ['/v1/billing', '/api/v1/billing'];
    for (const bPrefix of billingPrefixes) {
        app.get(`${bPrefix}/subscriptions`, getSubscriptionHandler);
        app.post(`${bPrefix}/subscriptions`, updateSubscriptionHandler);
        app.post(`${bPrefix}/subscriptions/cancel`, cancelSubscriptionHandler);
        app.post(`${bPrefix}/midtrans-token`, createMidtransTokenHandler);
        app.post(`${bPrefix}/midtrans-verify`, verifyMidtransPaymentHandler);
        app.all(`${bPrefix}/midtrans-notification`, handleMidtransWebhookHandler);
        app.all(`${bPrefix}/midtrans-webhook`, handleMidtransWebhookHandler);
        app.post(`${bPrefix}/mayar-checkout`, createMayarCheckoutHandler);
        app.post(`${bPrefix}/mayar-verify`, verifyMayarPaymentHandler);
        app.all(`${bPrefix}/mayar-webhook`, handleMayarWebhookHandler);
        app.get(`${bPrefix}/transactions`, getTransactionsHandler);
        app.get(`${bPrefix}/payment-methods`, getPaymentMethodsHandler);
        app.get(`${bPrefix}/gifts`, getGiftsHandler);
        app.post(`${bPrefix}/gifts/redeem`, redeemGiftHandler);
    }

    // --- REGISTER GITHUB OAUTH & MCP CONNECTOR ENDPOINTS ---
    const cryptoLib = require('crypto');
    const getGitHubCfg = () => {
        const clientId = (process.env.GITHUB_CLIENT_ID || '').trim();
        const clientSecret = (process.env.GITHUB_CLIENT_SECRET || '').trim();
        const frontendUrl = (process.env.AP_FRONTEND_URL || 'https://app.anticeil.com').replace(/\/+$/, '');
        const callbackUrl = (process.env.GITHUB_CALLBACK_URL || '').trim() || `${frontendUrl}/api/v1/connectors/github/callback`;
        return { clientId, clientSecret, callbackUrl, isConfigured: Boolean(clientId && clientSecret) };
    };
    const connectorPrefixes = ['/v1/connectors/github', '/api/v1/connectors/github'];
    for (const cPrefix of connectorPrefixes) {
        app.get(`${cPrefix}/status`, async (req) => {
            const cfg = getGitHubCfg();
            const userId = req.query?.userId || getReqUserId(req);
            const conn = await kvGet(`github_connector_${userId}`, null);
            return {
                configured: cfg.isConfigured,
                connected: Boolean(conn?.accessToken),
                login: conn?.login || null,
                name: conn?.name || null,
                avatarUrl: conn?.avatarUrl || null,
            };
        });
        app.get(`${cPrefix}/authorize`, async (req, reply) => {
            const cfg = getGitHubCfg();
            if (!cfg.isConfigured) {
                return reply.status(400).send({ error: 'GITHUB_OAUTH_NOT_CONFIGURED', message: 'GITHUB_CLIENT_ID / SECRET belum dikonfigurasi.' });
            }
            const userId = req.query?.userId || getReqUserId(req);
            const state = cryptoLib.randomBytes(16).toString('hex');
            await kvSet(`github_oauth_state_${state}`, { userId, createdAt: Date.now() });
            const params = new URLSearchParams({
                client_id: cfg.clientId,
                redirect_uri: cfg.callbackUrl,
                scope: 'repo read:user user:email',
                state,
            });
            return reply.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
        });
        app.get(`${cPrefix}/callback`, async (req, reply) => {
            const { code, state, error } = req.query || {};
            if (error) {
                return reply.type('text/html').send(`<html><body><script>window.opener?.postMessage({type:'ANTICEIL_GITHUB_ERROR',error:${JSON.stringify(String(error))}},'*');window.close();</script><p>OAuth dibatalkan: ${String(error)}</p></body></html>`);
            }
            const stateData = state ? await kvGet(`github_oauth_state_${state}`, {}) : {};
            const userId = stateData?.userId || 'default-user';
            if (state) await kvSet(`github_oauth_state_${state}`, null);
            const cfg = getGitHubCfg();
            if (!code || !cfg.isConfigured) {
                return reply.status(400).type('text/html').send('<html><body><p>Kode OAuth atau konfigurasi GitHub tidak valid.</p></body></html>');
            }
            try {
                const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                    method: 'POST',
                    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: cfg.callbackUrl }),
                });
                const tokenJson = await tokenRes.json();
                const accessToken = tokenJson?.access_token;
                if (!accessToken) throw new Error(tokenJson?.error_description || 'Gagal memperoleh access token GitHub');
                const userRes = await fetch('https://api.github.com/user', {
                    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json' },
                });
                const ghUser = await userRes.json();
                await kvSet(`github_connector_${userId}`, {
                    accessToken,
                    login: ghUser?.login,
                    name: ghUser?.name || ghUser?.login,
                    avatarUrl: ghUser?.avatar_url,
                    connectedAt: new Date().toISOString(),
                });
                return reply.type('text/html').send(
                    `<html><body style="font-family:sans-serif;background:#09090b;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h3>GitHub Terhubung (@${String(ghUser?.login || '')})</h3><p>Jendela ini akan tertutup otomatis...</p></div><script>try{window.opener&&window.opener.postMessage({type:'ANTICEIL_GITHUB_CONNECTED',login:${JSON.stringify(ghUser?.login || '')}},'*');}catch(e){}setTimeout(()=>window.close(),400);</script></body></html>`
                );
            } catch (err) {
                return reply.status(500).type('text/html').send(`<html><body><p>Gagal menghubungkan GitHub: ${String(err?.message || 'Error')}</p></body></html>`);
            }
        });
        app.delete(cPrefix, async (req) => {
            const userId = req.query?.userId || getReqUserId(req);
            await kvSet(`github_connector_${userId}`, null);
            return { success: true };
        });
        app.post(`${cPrefix}/mcp`, async (req, reply) => {
            const userId = req.body?.userId || getReqUserId(req);
            const conn = await kvGet(`github_connector_${userId}`, null);
            if (!conn?.accessToken) {
                return reply.status(401).send({ error: 'GITHUB_NOT_CONNECTED', message: 'Akun GitHub belum terhubung.' });
            }
            const { action = 'list_repos', owner, repo, path = '', query, title, body } = req.body || {};
            const headers = {
                Authorization: `Bearer ${conn.accessToken}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
            };
            try {
                if (action === 'list_repos') {
                    const r = await fetch('https://api.github.com/user/repos?sort=updated&per_page=15', { headers });
                    const list = await r.json();
                    return { success: true, action, data: (Array.isArray(list) ? list : []).map(it => ({ fullName: it.full_name, private: it.private, description: it.description, url: it.html_url, defaultBranch: it.default_branch })) };
                }
                if (action === 'search_code') {
                    const q = owner && repo ? `${query || ''} repo:${owner}/${repo}` : String(query || '');
                    const r = await fetch(`https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=10`, { headers });
                    const d = await r.json();
                    return { success: true, action, data: (d?.items || []).map(i => ({ name: i.name, path: i.path, repo: i.repository?.full_name, url: i.html_url })) };
                }
                if (!owner || !repo) return reply.status(400).send({ error: 'MISSING_REPO', message: 'Parameter owner dan repo wajib diisi.' });
                if (action === 'get_file_contents') {
                    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, { headers });
                    const d = await r.json();
                    const decoded = d?.content && d?.encoding === 'base64' ? Buffer.from(d.content, 'base64').toString('utf8') : undefined;
                    return { success: true, action, data: { name: d?.name, path: d?.path, content: decoded ?? d } };
                }
                if (action === 'list_issues') {
                    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=15`, { headers });
                    const list = await r.json();
                    return { success: true, action, data: (Array.isArray(list) ? list : []).map(i => ({ number: i.number, title: i.title, state: i.state, url: i.html_url })) };
                }
                if (action === 'create_issue') {
                    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: title || 'New Issue', body: body || '' }) });
                    const d = await r.json();
                    return { success: true, action, data: { number: d?.number, title: d?.title, url: d?.html_url } };
                }
                if (action === 'list_pull_requests') {
                    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=15`, { headers });
                    const list = await r.json();
                    return { success: true, action, data: (Array.isArray(list) ? list : []).map(p => ({ number: p.number, title: p.title, state: p.state, url: p.html_url })) };
                }
                return reply.status(400).send({ error: 'UNKNOWN_ACTION', message: `Action MCP GitHub tidak dikenal: ${action}` });
            } catch (err) {
                return reply.status(500).send({ error: 'GITHUB_MCP_ERROR', message: err?.message || 'Gagal menjalankan tool GitHub' });
            }
        });
    }

    // --- AUTOMATIC BACKGROUND SCHEDULER FOR SCHEDULED MESSAGES ---
    setInterval(async () => {
        try {
            const ds = await getDb();
            if (!ds || !dbReady) return;
            const nowIso = new Date().toISOString();
            const dueEvents = await ds.query(
                "SELECT * FROM anticeil_calendar_events WHERE status = 'scheduled' AND start_time <= $1 ORDER BY start_time ASC LIMIT 10",
                [nowIso]
            );
            if (!dueEvents || dueEvents.length === 0) return;

            for (const ev of dueEvents) {
                const channelId = ev.channel_id;
                if (!channelId) {
                    await ds.query("UPDATE anticeil_calendar_events SET status = 'cancelled' WHERE id = $1", [ev.id]);
                    continue;
                }
                const msgId = `msg-sched-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                const senderId = ev.user_id || 'system-scheduler';
                const senderName = 'Jadwal Pesan (Scheduler)';
                const senderEmail = 'scheduler@anticeil.com';
                const content = ev.description || ev.title;
                const now = new Date().toISOString();

                await ds.query(
                    `INSERT INTO anticeil_community_messages (id, channel_id, sender_id, sender_name, sender_email, sender_avatar, sender_role, content, attachments, reactions, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                    [msgId, channelId, senderId, senderName, senderEmail, null, 'bot', content, '[]', '{}', now, now]
                );

                await ds.query("UPDATE anticeil_calendar_events SET status = 'sent' WHERE id = $1", [ev.id]);

                const schedMsg = {
                    id: msgId,
                    channelId,
                    senderId,
                    senderName,
                    senderEmail,
                    senderAvatar: null,
                    senderRole: 'bot',
                    content,
                    createdAt: now,
                    attachments: [],
                    reactions: {},
            replyTo: body.replyTo || null,
                    isPinned: false,
                    pinnedAt: null,
                    pinnedBy: null
                };
                if (!memoryMessages[channelId]) memoryMessages[channelId] = [];
                memoryMessages[channelId].push(schedMsg);

                if (app.io) {
                    app.io.emit('COMMUNITY_CHAT_MESSAGE', schedMsg);
                }
            }
        } catch (schedErr) {}
    }, 15000);

    // --- REALTIME WEBRTC VIDEO/VOICE CALL & ACTIVITY ENGINE ---
    function getIOServer() {
        try {
            const serverMod = require("../../../server");
            if (serverMod && serverMod.app && serverMod.app.io) {
                return serverMod.app.io;
            }
        } catch (e) {}
        if (app && app.io) return app.io;
        return null;
    }

    function attachCallEngineToSocket(socket) {
        if (!socket || socket._anticeilCallEngineAttached) return;
        socket._anticeilCallEngineAttached = true;
        try {
            app.log.info({ socketId: socket.id }, '[Anticeil Call Engine] Attached call handlers to socket');
        } catch (e) {}

        socket.on('COMMUNITY_CALL_JOIN', (data, callback) => {
            const { channelId, user, hasVideo, hasAudio, isScreenSharing, plan } = data || {};
            if (!channelId || !user || !user.id) {
                return callback && callback({ success: false, message: 'Invalid payload' });
            }

            if (!activeCallRooms[channelId]) activeCallRooms[channelId] = [];
            const room = activeCallRooms[channelId];
            const isExisting = room.some(p => p.socketId === socket.id);
            const isPlus = Boolean(plan && (plan.includes('plus') || plan.includes('team') || plan.includes('enterprise')));

            // Free Plan Limit: Max 2 participants
            if (!isExisting && room.length >= 2 && !isPlus) {
                return callback && callback({
                    success: false,
                    code: 'UPGRADE_REQUIRED',
                    message: 'Batas peserta Free plan (maksimal 2 orang) tercapai. Upgrade ke Anticeil Plus untuk group call 3+ orang.'
                });
            }

            const resolvedHasVideo = Boolean(hasVideo || data?.mediaState?.hasVideo);
            const resolvedHasAudio = (hasAudio !== undefined ? hasAudio : data?.mediaState?.hasAudio) !== false;
            const resolvedIsScreenSharing = Boolean(isScreenSharing || data?.mediaState?.isScreenSharing);

            const participant = {
                socketId: socket.id,
                userId: user.id,
                userName: user.name || 'Pengguna Anticeil',
                userAvatar: user.avatar || null,
                hasVideo: resolvedHasVideo,
                hasAudio: resolvedHasAudio,
                isScreenSharing: resolvedIsScreenSharing,
                mediaState: {
                    hasVideo: resolvedHasVideo,
                    hasAudio: resolvedHasAudio,
                    isScreenSharing: resolvedIsScreenSharing
                },
                roomSize: room.length + (isExisting ? 0 : 1),
                joinedAt: Date.now()
            };

            const existingIdx = room.findIndex(p => p.socketId === socket.id);
            if (existingIdx >= 0) {
                room[existingIdx] = participant;
            } else {
                room.push(participant);
            }

            socket.join(`call_${channelId}`);
            socket.data.activeCallChannelId = channelId;
            socket.data.activeCallUserId = user.id;

            try {
                app.log.info({ channelId, userId: user.id, socketId: socket.id, roomSize: room.length }, '[Anticeil Call Engine] User joined call room');
            } catch (e) {}

            socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_USER_JOINED', participant);
            const io = socket.server || getIOServer();
            if (io) {
                io.emit('COMMUNITY_CALL_STATE', {
                    channelId,
                    active: true,
                    participantCount: room.length,
                    participants: room
                });
            }

            if (callback) {
                callback({
                    success: true,
                    participants: room.filter(p => p.socketId !== socket.id)
                });
            }
        });

        socket.on('COMMUNITY_CALL_SIGNAL', (data) => {
            const { channelId, targetSocketId, signal } = data || {};
            if (!channelId || !signal) return;
            const payload = {
                channelId,
                fromSocketId: socket.id,
                fromUserId: socket.data?.activeCallUserId,
                signal
            };
            const io = socket.server || getIOServer();
            if (targetSocketId) {
                if (io) {
                    io.to(targetSocketId).emit('COMMUNITY_CALL_SIGNAL', payload);
                } else {
                    socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_SIGNAL', payload);
                }
            } else {
                socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_SIGNAL', payload);
            }
        });

        socket.on('COMMUNITY_CALL_TOGGLE_MEDIA', (data) => {
            const { channelId, hasVideo, hasAudio, isScreenSharing, isSpeaking } = data || {};
            if (!channelId || !activeCallRooms[channelId]) return;
            const room = activeCallRooms[channelId];
            const p = room.find(p => p.socketId === socket.id);
            if (p) {
                if (hasVideo !== undefined) p.hasVideo = hasVideo;
                if (hasAudio !== undefined) p.hasAudio = hasAudio;
                if (isScreenSharing !== undefined) p.isScreenSharing = isScreenSharing;
            }
            socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_PEER_MEDIA_UPDATED', {
                socketId: socket.id,
                userId: socket.data?.activeCallUserId,
                hasVideo,
                hasAudio,
                isScreenSharing,
                isSpeaking
            });
        });

        socket.on('COMMUNITY_CALL_ACTIVITY_EVENT', (data) => {
            const { channelId, action, payload } = data || {};
            if (!channelId) return;

            if (!activeCallActivities[channelId]) {
                activeCallActivities[channelId] = {};
            }
            const act = activeCallActivities[channelId];

            if (action === 'ACTIVITY_LAUNCH') {
                act.appId = payload?.appId;
                act.appName = payload?.appName;
                act.hostUserId = payload?.hostUserId || socket.data?.activeCallUserId;
                act.hostUserName = payload?.hostUserName;
                act.hostUserAvatar = payload?.hostUserAvatar;
            } else if (action === 'ACTIVITY_STOP') {
                delete activeCallActivities[channelId];
            } else if (action === 'YOUTUBE_CHANGE_VIDEO') {
                act.videoId = payload?.videoId;
                act.currentTime = 0;
                act.isPlaying = true;
                act.updatedAt = Date.now();
                if (payload?.hostUserId) act.hostUserId = payload.hostUserId;
            } else if (action === 'YOUTUBE_PLAY') {
                act.isPlaying = true;
                if (typeof payload?.currentTime === 'number') act.currentTime = payload.currentTime;
                act.updatedAt = Date.now();
            } else if (action === 'YOUTUBE_PAUSE') {
                act.isPlaying = false;
                if (typeof payload?.currentTime === 'number') act.currentTime = payload.currentTime;
                act.updatedAt = Date.now();
            } else if (action === 'YOUTUBE_SEEK') {
                if (typeof payload?.currentTime === 'number') act.currentTime = payload.currentTime;
                if (payload?.isPlaying !== undefined) act.isPlaying = payload.isPlaying;
                act.updatedAt = Date.now();
            } else if (action === 'YOUTUBE_TIME_SYNC') {
                if (typeof payload?.currentTime === 'number') act.currentTime = payload.currentTime;
                if (payload?.isPlaying !== undefined) act.isPlaying = payload.isPlaying;
                act.updatedAt = Date.now();
            } else if (action === 'YOUTUBE_UPDATE_PLAYLIST') {
                if (Array.isArray(payload?.playlist)) act.playlist = payload.playlist;
            } else if (action === 'YOUTUBE_CHANGE_HOST') {
                if (payload?.hostUserId) act.hostUserId = payload.hostUserId;
                if (payload?.hostUserName) act.hostUserName = payload.hostUserName;
                if (payload?.hostUserAvatar !== undefined) act.hostUserAvatar = payload.hostUserAvatar;
            } else if (action === 'YOUTUBE_TOGGLE_EDIT_PERMISSION') {
                if (payload?.allowEveryoneEdit !== undefined) act.allowEveryoneEdit = payload.allowEveryoneEdit;
            } else if (action === 'YOUTUBE_SYNC_STATE') {
                if (payload?.videoId) act.videoId = payload.videoId;
                if (Array.isArray(payload?.playlist)) act.playlist = payload.playlist;
                if (payload?.hostUserId) act.hostUserId = payload.hostUserId;
                if (payload?.hostUserName) act.hostUserName = payload.hostUserName;
                if (payload?.hostUserAvatar !== undefined) act.hostUserAvatar = payload.hostUserAvatar;
                if (typeof payload?.currentTime === 'number') act.currentTime = payload.currentTime;
                if (payload?.isPlaying !== undefined) act.isPlaying = payload.isPlaying;
                act.updatedAt = Date.now();
            } else if (action === 'YOUTUBE_QUERY_STATE') {
                if (act.videoId) {
                    const elapsed = (act.isPlaying && act.updatedAt) ? (Date.now() - act.updatedAt) / 1000 : 0;
                    const estimatedTime = Math.max(0, (act.currentTime || 0) + elapsed);
                    socket.emit('COMMUNITY_CALL_ACTIVITY_EVENT', {
                        channelId,
                        fromSocketId: 'server',
                        fromUserId: 'server',
                        action: 'YOUTUBE_SYNC_STATE',
                        payload: {
                            videoId: act.videoId,
                            playlist: act.playlist || [],
                            hostUserId: act.hostUserId,
                            hostUserName: act.hostUserName,
                            hostUserAvatar: act.hostUserAvatar,
                            allowEveryoneEdit: act.allowEveryoneEdit ?? true,
                            currentTime: estimatedTime,
                            isPlaying: act.isPlaying ?? true,
                        }
                    });
                }
            } else if (action === 'ACTIVITY_QUERY' || action === 'QUERY_ACTIVE_ACTIVITY') {
                if (act.appId) {
                    socket.emit('COMMUNITY_CALL_ACTIVITY_EVENT', {
                        channelId,
                        fromSocketId: 'server',
                        fromUserId: 'server',
                        action: 'ACTIVITY_LAUNCH',
                        payload: { appId: act.appId, appName: act.appName || act.appId }
                    });
                }
            } else if (action === 'CHESS_MOVE') {
                act.chessFen = payload?.fen;
                act.chessHistory = payload?.history || [];
                act.chessLastMove = payload?.move;
                act.chessTurn = payload?.turn;
                if (payload?.whitePlayer) act.chessWhitePlayer = payload.whitePlayer;
                if (payload?.blackPlayer) act.chessBlackPlayer = payload.blackPlayer;
            } else if (action === 'CHESS_CLAIM_ROLE') {
                if (payload?.role === 'white') act.chessWhitePlayer = payload.player;
                if (payload?.role === 'black') act.chessBlackPlayer = payload.player;
            } else if (action === 'CHESS_RESET') {
                delete act.chessFen;
                delete act.chessHistory;
                delete act.chessLastMove;
                delete act.chessTurn;
            } else if (action === 'CHESS_QUERY_STATE') {
                if (act.chessFen || act.chessWhitePlayer || act.chessBlackPlayer) {
                    socket.emit('COMMUNITY_CALL_ACTIVITY_EVENT', {
                        channelId,
                        fromSocketId: 'server',
                        fromUserId: 'server',
                        action: 'CHESS_SYNC_STATE',
                        payload: {
                            fen: act.chessFen,
                            history: act.chessHistory || [],
                            lastMove: act.chessLastMove,
                            turn: act.chessTurn,
                            whitePlayer: act.chessWhitePlayer,
                            blackPlayer: act.chessBlackPlayer
                        }
                    });
                }
            }

            try {
                socket.join(`call_${channelId}`);
            } catch (e) {}

            socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_ACTIVITY_EVENT', {
                channelId,
                fromSocketId: socket.id,
                fromUserId: socket.data?.activeCallUserId,
                action,
                payload
            });
        });

        const leaveCurrentCall = () => {
            const channelId = socket.data?.activeCallChannelId;
            if (!channelId || !activeCallRooms[channelId]) return;
            activeCallRooms[channelId] = activeCallRooms[channelId].filter(p => p.socketId !== socket.id);
            socket.to(`call_${channelId}`).emit('COMMUNITY_CALL_USER_LEFT', {
                channelId,
                socketId: socket.id,
                userId: socket.data?.activeCallUserId
            });
            socket.leave(`call_${channelId}`);
            socket.data.activeCallChannelId = null;

            const room = activeCallRooms[channelId];
            if (room && room.length === 0) {
                delete activeCallRooms[channelId];
                delete activeCallActivities[channelId];
            }
            const io = socket.server || getIOServer();
            if (io) {
                io.emit('COMMUNITY_CALL_STATE', {
                    channelId,
                    active: (room && room.length > 0) || false,
                    participantCount: room ? room.length : 0,
                    participants: room || []
                });
            }
        };

        socket.on('COMMUNITY_CALL_LEAVE', () => {
            leaveCurrentCall();
        });

        socket.on('disconnect', () => {
            leaveCurrentCall();
        });
    }

    // Attach via onReady hook
    app.addHook('onReady', async () => {
        const io = getIOServer();
        if (io) {
            try {
                app.log.info('[Anticeil Call Engine] Bound to Socket.IO server onReady');
            } catch (e) {}
            io.on('connection', (socket) => {
                attachCallEngineToSocket(socket);
            });
            if (io.sockets && io.sockets.sockets) {
                for (const [_, s] of io.sockets.sockets) {
                    attachCallEngineToSocket(s);
                }
            }
        }
    });

    // Also attach via websocketService.addListener for all authenticated USER sockets
    const callEvents = [
        'COMMUNITY_CALL_JOIN',
        'COMMUNITY_CALL_SIGNAL',
        'COMMUNITY_CALL_TOGGLE_MEDIA',
        'COMMUNITY_CALL_ACTIVITY_EVENT',
        'COMMUNITY_CALL_LEAVE'
    ];
    for (const evt of callEvents) {
        websockets_service_1.websocketService.addListener(shared_1.PrincipalType.USER, evt, (socket) => {
            attachCallEngineToSocket(socket);
            return async (data, principal, projectId, callback) => {};
        });
    }

    // --- INTERCEPT PIECE BUNDLE DOWNLOAD FOR ANTICEIL CHAT (WORKER ENGINE) ---
    const interceptPieceBundle = async (req, reply) => {
        const rawUrl = decodeURIComponent(req.raw?.url || req.url || '');
        if (rawUrl.includes('/pieces/bundle') && (rawUrl.includes('anticeil-chat') || rawUrl.includes('@activepieces/piece-anticeil-chat'))) {
            console.log('[Anticeil Piece Interceptor] Intercepted bundle download request:', req.raw?.url || req.url);
            app.log.info({ url: req.url }, '[Anticeil Piece Interceptor] Intercepted bundle download request');
            const fs = require('fs');
            const path = require('path');
            const candidatePaths = [
                '/usr/src/app/packages/pieces/community/anticeil-chat/activepieces-piece-anticeil-chat-0.1.0.tgz',
                '/usr/src/app/activepieces-piece-anticeil-chat-0.1.0.tgz',
                path.resolve('packages/pieces/community/anticeil-chat/activepieces-piece-anticeil-chat-0.1.0.tgz'),
                path.resolve('activepieces-piece-anticeil-chat-0.1.0.tgz'),
                path.join(__dirname, '../../../../../../packages/pieces/community/anticeil-chat/activepieces-piece-anticeil-chat-0.1.0.tgz')
            ];
            for (const p of candidatePaths) {
                if (fs.existsSync(p)) {
                    console.log('[Anticeil Piece Interceptor] Found bundle tgz. Serving:', p);
                    app.log.info({ path: p }, '[Anticeil Piece Interceptor] Serving bundle tgz');
                    return reply
                        .status(200)
                        .header('Content-Type', 'application/octet-stream')
                        .header('Content-Disposition', 'attachment; filename="activepieces-piece-anticeil-chat-0.1.0.tgz"')
                        .send(fs.readFileSync(p));
                }
            }
            console.error('[Anticeil Piece Interceptor] Piece tarball NOT found in candidate paths:', candidatePaths);
        }
    };
    app.addHook('onRequest', interceptPieceBundle);
    app.addHook('preHandler', interceptPieceBundle);
}



