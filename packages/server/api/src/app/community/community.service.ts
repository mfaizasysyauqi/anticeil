import fs from 'node:fs';
import path from 'node:path';
import { storeEntryService } from '../store-entry/store-entry.service';

const inMemoryStore = new Map<string, any>();
const COMMUNITY_PROJECT_ID = 'comm_vault_oracle_01';
const BACKUP_FILE = path.resolve(process.cwd(), 'cache', 'community-store-backup.json');

// Initialize memory from disk snapshot if available on startup
try {
  if (fs.existsSync(BACKUP_FILE)) {
    const raw = fs.readFileSync(BACKUP_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      inMemoryStore.set(k, v);
    }
  }
} catch {
  // Ignore backup load errors
}

const persistBackup = () => {
  try {
    const dir = path.dirname(BACKUP_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, any> = {};
    for (const [k, v] of inMemoryStore.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(BACKUP_FILE, JSON.stringify(obj, null, 2), 'utf-8');
  } catch {
    // Ignore backup write errors
  }
};

export const communityService = {
  get: async <T = any>(key: string, defaultValue: T): Promise<T> => {
    // 1. Check L1 Memory Cache
    if (inMemoryStore.has(key)) {
      return inMemoryStore.get(key);
    }

    // 2. Query L2 Database (PostgreSQL on Oracle VM)
    try {
      const entry = await storeEntryService.getOne({
        projectId: COMMUNITY_PROJECT_ID,
        key: `comm_${key}`.substring(0, 120),
      });
      if (entry && entry.value !== undefined && entry.value !== null) {
        inMemoryStore.set(key, entry.value);
        return entry.value as T;
      }
    } catch {
      // Database not yet connected or initializing
    }

    return defaultValue;
  },

  set: async <T = any>(key: string, value: T): Promise<T> => {
    inMemoryStore.set(key, value);
    persistBackup();

    // Persist to PostgreSQL on Oracle VM
    try {
      await storeEntryService.upsert({
        projectId: COMMUNITY_PROJECT_ID,
        request: {
          key: `comm_${key}`.substring(0, 120),
          value,
        },
      });
    } catch {
      // If DB is offline, memory + local backup keeps state intact
    }

    return value;
  },

  delete: async (key: string): Promise<boolean> => {
    const res = inMemoryStore.delete(key);
    persistBackup();

    try {
      await storeEntryService.delete({
        projectId: COMMUNITY_PROJECT_ID,
        key: `comm_${key}`.substring(0, 120),
      });
    } catch {
      // Ignore DB error
    }

    return res;
  },

  clearColonies: async (): Promise<{ memoryKeysRemoved: number; dbRowsRemoved: number }> => {
    const prefixes = [
      'community_colonies',
      'community_colony_',
      'colony_channels_',
      'colony_invites_',
      'colony_bans_',
      'colony_roles_',
      'colony_audit_',
      'colony_onboarding_',
      'colony_webhooks_',
    ];

    let memoryKeysRemoved = 0;
    for (const key of Array.from(inMemoryStore.keys())) {
      if (prefixes.some((p) => key.startsWith(p))) {
        inMemoryStore.delete(key);
        memoryKeysRemoved += 1;
      }
    }
    persistBackup();

    let dbRowsRemoved = 0;
    try {
      dbRowsRemoved = await storeEntryService.deleteByPrefixes({
        projectId: COMMUNITY_PROJECT_ID,
        prefixes: prefixes.map((p) => `comm_${p}`),
      });
    } catch (err) {
      console.error('[communityService.clearColonies] DB delete error:', err);
    }

    // Explicitly reset community_colonies to [] in memory, backup, and DB
    await communityService.set('community_colonies', []);

    return { memoryKeysRemoved, dbRowsRemoved };
  },

  listKeysByPrefix: async (prefix: string): Promise<string[]> => {
    const keys = new Set<string>();
    for (const key of inMemoryStore.keys()) {
      if (key.startsWith(prefix)) {
        keys.add(key);
      }
    }
    try {
      const dbKeys = await storeEntryService.listKeysByPrefix({
        projectId: COMMUNITY_PROJECT_ID,
        prefix: `comm_${prefix}`,
      });
      for (const dbKey of dbKeys) {
        if (dbKey.startsWith('comm_')) {
          keys.add(dbKey.slice('comm_'.length));
        }
      }
    } catch {
      // If DB is offline, fallback to in-memory keys
    }
    return Array.from(keys);
  },
};
